/**
 * What stands behind a secret's name in free text: a real value, or words that only say where the secret comes from, such
 * as `$MY_TOKEN` or `your-key-here`. And the places where a header or a command has a secret that the rules of
 * secret-redaction.ts do not see: a short value, a value after an option, the password of `curl -u`. Internal:
 * `redactSecretsInText` is the one caller, for every output that masks secrets in text.
 */
import { regExpExec, regExpMatchAll, regExpReplace, regExpTester } from "./own-fields.js";

const anyOf = (...patterns: readonly RegExp[]): ((value: string) => boolean) => {
  const tests = patterns.map((pattern) => regExpTester(pattern));
  return (value) => tests.some((test) => test(value));
};

/** A name as people write one: `NAME`, `name`, `accessToken`, `Token`, `my_token`. Letters in any mix, as a generated value has them, are none. */
const NAME = String.raw`(?:[A-Z][A-Z_]*|_?[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*(?:_[a-z]+)*)`;
const NAMES = String.raw`${NAME}(?:(?:\?\.|\.|::|->)${NAME})*`;

/** `$NAME`, `${NAME}`, `${NAME:-word}`, `$(command`, `%NAME%`, `%s`, `{name}` and `${{ secrets.NAME }}`. */
const isVariable = anyOf(
  new RegExp(String.raw`^\$(?:env:)?(?:${NAME}|[A-Z_][A-Z0-9_]*|[0-9@*#?!])?[\]}]*$`),
  /^\$\{(?:[A-Za-z_]\w*|[^}\d]*)\}?$/,
  /^\$(?:\([a-z./][\w./-]*(?:\)|$)|\{\{)/,
  /^%(?:[A-Z_]+%|[a-z]$)$/,
  new RegExp(String.raw`^\{\{?(?:${NAMES}\}\}?)?$`),
);
/** `<your key>`, `[token]`, `your-key-here`, `changeme`, `sk-...`, `****`, and the marks of this masking itself. */
const isPlaceholder = anyOf(
  /^<(?:[a-z][a-z _./|-]*|[A-Z][A-Z _./|-]*|[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*)>?$/,
  /^<[A-Za-z][^<>\d]{0,40}>$/,
  /^<your [^<>]{1,60}>$/i,
  /^\[(?:[a-z][a-z _-]*|[A-Z][A-Z _-]*)\]?$/,
  /^\[redacted[^\]]*(?:\][^A-Za-z0-9]*)?$/i,
  /^your[-_.][A-Za-z._-]*$/i,
  /^change[-_]?(?:me|it)$/i,
  /^[A-Za-z_-]{0,12}(?:\.{3}|…)$/,
  /^[*xX•.…_-]{2,}$/,
  /^(?:\\[nrt])+$/,
);
/** What code or a guide has behind such a name: a type, a constant, the scheme of a header, an option, a look-up, an expression, or another name of the same secret. */
const isCode = anyOf(
  /^(?:string|str|number|boolean|bool|bytes|int|object|any|unknown|never|void|undefined|unset|null|nil|none|true|false|on|off|lambda|await|new|bearer|basic)(?:\[\]|\|[A-Za-z|]*)?$/i,
  /^-(?:[a-z]|-[a-z][a-z-]*)$/,
  new RegExp(String.raw`^(?=[A-Za-z_.]{4})${NAMES}[[(](?:[\w.$,?:]*[)\]][^\d]*)?$`),
  new RegExp(
    String.raw`^(?:(?:process|import\.meta|Deno)\.env|os\.environ|env|self|this|cfg|config|settings|options|opts|props|args|params|ctx|context|request|req|response|res|input|secrets|credentials|session|user|state|data|body)(?:\??\.${NAME})+$`,
  ),
  new RegExp(
    String.raw`^${NAME}(?:\??\.${NAME})*\??\.[a-z_]*(?:[Tt]oken|[Ss]ecret|[Pp]assword|[Kk]ey|TOKEN|SECRET|PASSWORD|KEY)$`,
  ),
  /^\((?:[a-z]+|\.[*+]\??\).*|[A-Za-z_,]*\)=>.*)$/,
  /^\[\^(?:[^\]]{1,4}\][*+]?\W*)?$/,
  /^(?:[A-Za-z]+_)*(?:passw(?:or)?d|passwd|pwd|secret|tokens?|api_?keys?|key|credentials?)$/i,
  /^[a-z]+(?:[A-Z][a-z]+)*(?:Password|Secret|Token|Key|Credentials?)$/,
);
/** A second assignment in the same word, `$A;password=b`: the word is not one stand-in. */
const isAssignment = regExpTester(/=(?![>=]|$)/);

/** `value` without the quote in front of it and the punctuation behind it. */
function bare(value: string): string {
  const start = value[0] === '"' || value[0] === "'" ? 1 : 0;
  let end = value.length;
  while (
    end > start &&
    (",;:)`\\".includes(value[end - 1]!) || (value[end - 1] === "." && value[end - 2] !== "."))
  )
    end -= 1;
  return value.slice(start, end);
}

/** Whether `value`, found behind a secret's name, stands for the secret and is not one. */
export function isStandIn(value: string): boolean {
  const word = bare(value);
  return (
    word === "" ||
    (word.length <= 200 &&
      !isAssignment(word) &&
      (isVariable(word) || isPlaceholder(word) || isCode(word)))
  );
}

const LAST_WORD = /\S+$/;
/** The mark of an earlier rule, or of the model's screen. */
const MARK = /^\[redacted[^\]]*\]/i;
/** What a sentence has behind a value written as code, "`token=x`, which": no part of the value. */
const AFTER_CODE = /^([^`]+)(`[^`\w]*(?:-[a-z]+)?)$/;

/**
 * The mask for one match of a rule that reads a name and then a value, without a space in the value: the value goes, but
 * a stand-in stays as it is.
 */
export function maskValue(match: string, mark: string): string {
  const start = regExpReplace(match, LAST_WORD, "").length || match.indexOf("=") + 1;
  const [, value, after] = regExpExec(AFTER_CODE, match.slice(start)) ?? [
    match,
    match.slice(start),
    "",
  ];
  // A mark that stands there stays, and what is stuck to it goes.
  const done = regExpExec(MARK, value!)?.[0] ?? "";
  return isStandIn(value!.slice(done.length))
    ? match
    : match.slice(0, start) + done + mark + after!;
}

const hasLetter = regExpTester(/[A-Za-z]/);
const hasDigit = regExpTester(/\d/);
const isNumber = regExpTester(/^[\d.]+$/);
const isPasswordName = regExpTester(/passw|pwd/i);
/** A version, a date, a path, an address, a number: never a secret by its form. */
const isPlainValue = anyOf(
  /^v?\d+(?:\.\d+)+(?:[-+][\w.-]+)?$/,
  /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-][\d:]+)?)?$/,
  /^(?:\.{1,2}|~)?\//,
  /^[a-z][a-z0-9+.-]*:\/\//i,
  /^0x[\da-f_]{1,12}$/i,
);
/** `sha256`, `uint256`, `my-token-1`, `86400s`: words with a number. Behind a password's name even this is one. */
const isNumberedWord = anyOf(
  /^\d+(?:ms|[smhdwkb]|[kmg]i?b)$/i,
  /^[A-Za-z]+\d{1,3}$/,
  /^[A-Za-z]+(?:[-_.:][A-Za-z]+)*(?:[-_.:]\d{1,4})?$/,
  /^[a-z]+(?:[-_.][a-z]+)+[-_.]?\d{1,4}$/i,
);
/** `process.env.S3_TOKEN`, `STORE_2.token`: a look-up, where it stands without quotes. */
const isMemberAccess = regExpTester(/^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/);

function isShortSecret(name: string, value: string, isQuoted: boolean): boolean {
  if (!hasLetter(value) || !hasDigit(value) || isStandIn(value) || isPlainValue(value))
    return false;
  return (isQuoted || !isMemberAccess(value)) && (isPasswordName(name) || !isNumberedWord(value));
}

const endsInQuote = regExpTester(/["']$/);
/** What ends a command, or a line; also a line break as JSON writes it. In double quotes only `$(` begins another command. */
const COMMAND_END = /[;|&<>`\r\n]|\$\(|\\[nr]/g;
const VALUE_END = /[;|&<>]|\$\(|\\[nr]/;
const SUBSTITUTION = /\$\(/;
/** Where the value ends that stands behind `before`: a command that follows it without a space is no part of it. */
function valueEnd(before: string, value: string): number {
  const quote = before[before.length - 1];
  if (quote === "'") return value.length;
  return regExpExec(quote === '"' ? SUBSTITUTION : VALUE_END, value)?.index ?? value.length;
}
/** A name that ends in a word for a secret, `:` or `=`, and a whole value of six characters or more. */
const NAMED_VALUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|(?:api|access|private|auth|secret)[_-]?key|token)\d?)((?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)([^\s"'\`\\,;()[\]{}<>&|]{6,})(?=["'\`\\\s,;)\]}<>&|]|$)`,
  "gi",
);
/** `--password X`, `--api-key X`: an option, a space and its value. */
const OPTION_VALUE =
  /(?<![\w-])(--?(?:[a-z]+[-_])*(?:passwords?|passwd|passphrase|(?:api|access|secret|auth)[-_]?key|secret|token)[ \t]+["']?)(?![-{~/]|[\w.-]+=[^=\s"'])([^\s"'`]{6,})/gi;
/** An authorization header, also without a scheme. */
const AUTHORIZATION =
  /(\bauthorization(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?(?:(?:Bearer|Basic|Token|ApiKey)[ \t]+)?)(?!AWS4-)([\w.~+/-]{8,}=*)/gi;
/** The key of an Azure connection string. */
const ACCOUNT_KEY = /(\bAccountKey=)([^\s"'`;&]+)/gi;
/** `-u name:password` and its long forms; only behind `curl` or `wget`, as `docker run -u 1000:1000` is something else. */
const USER_OPTION =
  /((?<=\s)(?:-[a-zA-Z]*u|--user|--proxy-user)(?:[ \t]+|=)?["']?)([^\s"'`:/]*):([^\s"'`]*)/g;
const isFetch = regExpTester(/^(?:[\s;|&(/])?(?:curl|wget)(?:\.exe)?\s/);
/** `sshpass -p X` and `mysql -pX`: programs that take a password right there. */
const PASSWORD_OPTION =
  /((?:\bsshpass[ \t]+-p[ \t]*|\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n;|]{0,200}?[ \t]-p)["']?)([^\s"'`]+)/g;

/** Masks the secrets that stand where only a header or a program says that they are one, and the short ones behind a name. */
export function maskPlacedSecrets(text: string, mark: string): string {
  const isReal = (value: string): boolean =>
    hasDigit(value) && !isNumber(value) && !isStandIn(value);
  const masked = (out: string, pattern: RegExp, isSecret: (value: string) => boolean): string =>
    regExpReplace(out, pattern, (match, before: string, value: string) => {
      const end = valueEnd(before, value);
      return isSecret(value.slice(0, end)) ? before + mark + value.slice(end) : match;
    });
  let out = regExpReplace(
    text,
    NAMED_VALUE,
    (match, name: string, between: string, value: string) =>
      isShortSecret(name, value, endsInQuote(between)) ? name + between + mark : match,
  );
  out = masked(out, OPTION_VALUE, (value) => value.length >= 6 && isReal(value));
  out = masked(out, AUTHORIZATION, isReal);
  out = masked(out, ACCOUNT_KEY, (value) => !isStandIn(value));
  out = regExpReplace(
    out,
    USER_OPTION,
    (match, option: string, user: string, value: string, at: number, whole: string) => {
      const password = value.slice(0, valueEnd(option, value));
      // With no password the key stands as the name: `curl -u KEY:`.
      const isKey = password === "" && user.length >= 16 && isReal(user);
      if ((!isKey && isStandIn(password)) || !isFetching(whole, at)) return match;
      const name = isKey ? `${option}${mark}:` : `${option}${user}:${mark}`;
      return name + value.slice(password.length);
    },
  );
  return masked(out, PASSWORD_OPTION, (value) => !isStandIn(value));
}

// ── values in quotes ── This text stands twice, in @omega/core (secret-text-values.ts) and in @omega/cli
// (chat/sensitive-text-redaction.ts), because core gives no name of it to others; a test of the chat keeps both alike.

/** What leads to a value; the match ends in front of it, or of its quote. */
interface LeadsToValue {
  /** `NAME=`, `"name": ` and `--name `, with the name as the first group. */
  readonly before: readonly RegExp[];
  /** `-e "NAME=`: the quote, the first group, stands in front of the name, the second. */
  readonly inside: RegExp;
}

interface QuotedValue {
  readonly name: string;
  /** Where it begins, with its quote, and where it ends. */
  readonly at: number;
  readonly end: number;
  readonly opening: string;
  readonly closing: string;
  readonly value: string;
  readonly isClosed: boolean;
  /** A blank or a quote is in it: a rule that reads up to the first one shows the rest. */
  readonly isLong: boolean;
  /** Where more of the same word begins behind the first quotes. */
  readonly goesOnAt: number;
  /** False where its quote closes a text that began in front of the name, as in `line.startsWith("API_KEY=")`: there is no value then. */
  readonly isOpening: boolean;
}

/** A quote that stands open, or `$(`: its sign, and the backslashes in front of it. */
interface OpenQuote {
  readonly sign: string;
  readonly depth: number;
  /** Where it closes, once somebody has asked. */
  end?: number;
}

/** So far a value may go over line ends, where a command begins with its name: a password of several lines. */
const MOST_OVER_LINES = 2_000;
/** So far `$(` is read for the bracket that closes it. */
const MOST_IN_BRACKETS = 2_000;
/** `'`, `"`, `$'`, and each of them behind the backslashes that JSON puts in front of it. */
const OPENING = /\$?\\{0,15}["']/y;
/** `password='" + word + "'` in a program: the value stands outside the quotes. */
const CODE_BETWEEN = /\\{0,15}["'](?:$|[\s+,);.&])/y;
const hasBlankOrQuote = regExpTester(/[\s"']/);
/** What ends a word of a command, or of a program. */
const WORD_ENDS = " \t\r\n\v\f\u00a0;|&<>)]},`";
/** A quote in front of one of these closes something around the word, and does not go on with it. */
const isBehindWord = regExpTester(/^(?:$|[\s,;:)}\]+>])/);
/** Only names of other values and commands that fetch one, such as `$HOST:$PORT` or `$(cat file)`. */
const isReferences = regExpTester(
  /^(?:\$[\w$]+|\$\{\w+(?::-\w*)?\}|\$\{\{[^{}"']*\}\}|\$\((?:[^()"']|"[^"]*"|'[^']*')*\)|`[^`]*`|[\s:/@._-])+$/,
);

const matchAt = (pattern: RegExp, text: string, at: number): string | undefined => {
  pattern.lastIndex = at;
  return regExpExec(pattern, text)?.[0];
};
const depthOf = (opening: string): number => opening.length - (opening[0] === "$" ? 2 : 1);
const isLetter = regExpTester(/[A-Za-z\d]/);

/**
 * Tells what stands open in the line in front of a place, the innermost: a quote, a quote behind backslashes in a quote, or
 * `$(` in a quote. The places have to come in the order of the text.
 */
function openInFront(text: string): (at: number) => OpenQuote | undefined {
  const open: OpenQuote[] = [];
  let read = 0;
  return (at) => {
    for (; read < at; read += 1) {
      const sign = text[read]!;
      const top = open[open.length - 1];
      if (sign === "\n") open.length = 0;
      if (sign === "(" && top?.sign !== "'" && (top?.sign === "(" || text[read - 1] === "$"))
        open.push({ sign, depth: 0 });
      if (sign === ")" && top?.sign === "(") open.pop();
      if (sign !== '"' && sign !== "'") continue;
      let depth = 0;
      while (depth < 16 && text[read - depth - 1] === "\\") depth += 1;
      // It closes the one that is like it, and with it what was not closed inside, but nothing in front of a bracket.
      let like = open.length - 1;
      while (like >= 0 && open[like]!.sign !== "(" && !isLike(open[like]!, sign, depth)) like -= 1;
      if (like >= 0 && open[like]!.sign !== "(") open.length = like;
      else if (top !== undefined && top.sign !== "(" && depth <= top.depth) continue; // a sign in the text
      else if (sign === '"' || !isLetter(text[read - 1] ?? "") || !isLetter(text[read + 1] ?? ""))
        open.push({ sign, depth }); // not the apostrophe in `don't`
    }
    return open[open.length - 1];
  };
}
const isLike = (open: OpenQuote, sign: string, depth: number): boolean =>
  open.sign === sign && open.depth === depth;

/** Behind the bracket that closes `$(` at `at`; undefined when none does. Quotes inside have a life of their own. */
function closedBracket(text: string, at: number): number | undefined {
  let depth = 0;
  let quote = "";
  const limit = Math.min(text.length, at + MOST_IN_BRACKETS);
  for (let read = at + 1; read < limit; read += 1) {
    const sign = text[read]!;
    if (quote !== "") quote = sign === quote ? "" : quote;
    else if (sign === '"' || sign === "'") quote = sign;
    else if (sign === "(") depth += 1;
    else if (sign === ")" && (depth -= 1) === 0) return read + 1;
  }
  return undefined;
}

/** Behind the quote that closes `opening`, whose value begins at `from`; undefined when none does before `limit`. */
function closedAt(text: string, opening: string, from: number, limit: number): number | undefined {
  const sign = opening[opening.length - 1]!;
  const depth = depthOf(opening);
  let last: number | undefined;
  for (let read = from; ; ) {
    const at = text.indexOf(sign, read);
    if (at === -1 || at >= limit) break;
    // The quotes in `"$(cat "$FILE")"` belong to the command in it.
    const bracket = opening === '"' ? text.slice(read, at).indexOf("$(") : -1;
    const behind = bracket === -1 ? undefined : closedBracket(text, read + bracket);
    if (behind !== undefined) {
      read = behind;
      continue;
    }
    let slashes = 0;
    while (at - slashes > from && text[at - slashes - 1] === "\\") slashes += 1;
    if (slashes >= depth && (slashes - depth) % (2 * (depth + 1)) === 0) return at + 1;
    last = at + 1;
    read = at + 1;
  }
  // A program reads `'a\' b'` to its end, and a shell reads `'a\'` as a whole value.
  return opening === "'" ? last : undefined;
}

/** Where the quote closes that stands open around `from`: found once for all values in it. */
function endOf(
  text: string,
  outer: OpenQuote | undefined,
  from: number,
  lineEnd: (from: number) => number,
): number {
  if (outer === undefined || outer.sign === "(") return Infinity;
  if (outer.end === undefined || outer.end < from) {
    const opening = "\\".repeat(outer.depth) + outer.sign;
    const behind = closedAt(text, opening, from, lineEnd(from));
    outer.end = behind === undefined ? Infinity : behind - opening.length;
  }
  return outer.end;
}

/** The word that begins at `at`. Right behind `=` it is one of a shell: quotes and letters go on with it, as in `'it'"'"'s'`. */
function quotedValueAt(
  text: string,
  name: string,
  at: number,
  lineEnd: (from: number) => number,
  outer: OpenQuote | undefined,
): QuotedValue | undefined {
  const isAssigned = text[at - 1] === "=";
  const opening = matchAt(OPENING, text, at) ?? "";
  const from = at + opening.length;
  if (
    opening === ""
      ? !isAssigned || "=[{(".includes(text[at] ?? " ") // a comparison, a list, an object, a call
      : matchAt(CODE_BETWEEN, text, from) !== undefined
  )
    return undefined;
  const isOuter = (quote: string): boolean =>
    outer !== undefined && isLike(outer, quote[quote.length - 1]!, depthOf(quote));
  // It ends with the text in quotes that it stands in, also where nothing closes it.
  const line = Math.max(from, Math.min(lineEnd(from), endOf(text, outer, from, lineEnd)));
  if (opening !== "" && isOuter(opening)) {
    const value = text.slice(from, line);
    const rest = { closing: "", isClosed: false, goesOnAt: line, isOpening: false };
    return { name, at, end: line, opening, value, isLong: hasBlankOrQuote(value), ...rest };
  }
  const closed =
    opening === ""
      ? at
      : (closedAt(text, opening, from, line) ??
        (isAssigned && outer === undefined && isAtCommand(text, at - name.length - 1)
          ? closedAt(text, opening, from, from + MOST_OVER_LINES)
          : undefined));
  if (closed === undefined) {
    const value = text.slice(from, line);
    return {
      name,
      at,
      end: line,
      opening,
      closing: "",
      value,
      isClosed: false,
      isLong: hasBlankOrQuote(value),
      goesOnAt: line,
      isOpening: true,
    };
  }
  let end = closed;
  if (isAssigned && depthOf(opening || "'") === 0)
    while (end < text.length && !WORD_ENDS.includes(text[end]!)) {
      if (opening === "" && text[end] === "(") break; // a call in a program
      if (text[end] === "\\" && "nrt".includes(text[end + 1] ?? " ")) break; // a line end, as a program writes it
      const next = `$\\"'`.includes(text[end]!) ? matchAt(OPENING, text, end) : undefined;
      if (next === undefined || depthOf(next) > 0) {
        end += text[end] === "\\" ? 2 : 1;
        continue;
      }
      const inner = end + next.length;
      if (isOuter(next)) break;
      const close = isBehindWord(text.slice(inner, inner + 1))
        ? undefined
        : closedAt(text, next, inner, line);
      if (close === undefined) break;
      end = close;
    }
  end = Math.min(end, Math.max(closed, line));
  const closing = opening[0] === "$" ? opening.slice(1) : opening;
  const value = text.slice(from, end === closed ? end - closing.length : end);
  return {
    name,
    at,
    end,
    opening,
    closing,
    value,
    isClosed: true,
    isLong: hasBlankOrQuote(value),
    goesOnAt: closed,
    isOpening: true,
  };
}

/** The values behind the names of `leads`, in the order of the text. One can stand inside another. */
function quotedValues(text: string, leads: LeadsToValue): readonly QuotedValue[] {
  if (!text.includes('"') && !text.includes("'") && !text.includes("\\ ")) return [];
  let [knownFrom, knownEnd] = [0, -1];
  const lineEnd = (from: number): number => {
    if (from < knownFrom || from > knownEnd) {
      knownFrom = from;
      const newline = text.indexOf("\n", from);
      knownEnd = newline === -1 ? text.length : newline;
    }
    return knownEnd;
  };
  const found: QuotedValue[] = [];
  for (const pattern of leads.before) {
    let last: QuotedValue | undefined;
    const outerAt = openInFront(text);
    for (const { 0: lead, 1: name, index } of regExpMatchAll(text, pattern)) {
      const at = index + lead.length;
      // `a='b='c='d` is one word, read once: the quote behind `b=` closes the one in front of it.
      if (last !== undefined && at >= last.goesOnAt - last.closing.length && at < last.end)
        continue;
      const value = quotedValueAt(text, name!, at, lineEnd, outerAt(at));
      if (value === undefined) continue;
      found.push(value);
      if (value.isOpening) last = value;
    }
  }
  for (const { 0: lead, 1: quote, 2: name, index } of regExpMatchAll(text, leads.inside)) {
    const at = index + lead.length;
    const close = closedAt(text, quote!, at, lineEnd(at));
    if (close === undefined) continue;
    const end = close - quote!.length;
    const value = text.slice(at, end);
    const isLong = hasBlankOrQuote(value);
    const quotes = { opening: "", closing: "", isClosed: true, goesOnAt: end, isOpening: true };
    found.push({ name: name!, at, end, value, isLong, ...quotes });
  }
  return found.sort((a, b) => a.at - b.at || b.end - a.end);
}

/** As much of a value as the rules for one word read. */
const FIRST_WORD = /^[^\s"'`,}{]*/;
/** What ends a command, in quotes or not. */
const holdsCommandEnd = regExpTester(/[;|&<>`\r\n]|\$\(|\\[nr]/);
/** `API_TOKEN` and `--password`, not `--password-command`. */
const namesSecret = regExpTester(/(?:keys?|secrets?|tokens?|passwords?|phrases?|passwd|pwd|authorization|credentials?)\d?$/i);
/** A program that runs a text. It can take the text out of a variable under another name. */
const runsText = regExpTester(
  /(?<![\w.-])(?:(?:ba|da|z|k|a|fi)?sh[ \t]+(?:-[\w-]+[ \t]+){0,4}-\w*c(?!\w)|(?:python|node|perl|ruby|php)[\d.]*[ \t]+(?:-[\w-]+[ \t]+){0,4}(?:-\w*[cepr](?!\w)|--eval|--print)|(?:eval|source|printenv|iex|invoke-expression)(?![\w=-])|env[ \t]+-S)/i,
);
/** The same for a text that comes in from the left or from behind. */
const takesText = regExpTester(/\|[ \t]*(?:[\w./-]{0,80}\/)?(?:ba|da|z|k|a|fi)?sh(?![\w-])|<<<|(?<![\w.-])xargs(?![\w-])/i);
const USE = /\$(?:env:)?\{?([A-Za-z_]\w*)|(?<![\w$-])([A-Za-z_]\w*)(?![\w-]|\\{0,15}["']?[ \t]*[:=])/g;
/** What stands in front of a command: the end of another one, or a program that runs a text. */
const COMMAND_START =
  /[;|&({`\r\n]|(?:^|[ \t])(?:-\w*c|-e|--eval|eval|exec|source|iex|invoke-expression)[ \t]+/gi;
const isOnlyInFront = regExpTester(
  /^[\s"'\\]*(?:(?:[A-Za-z_]\w*=[^\s"']*|!|then|do|else|export|sudo|command|nohup|time|env|nice)[ \t]+)*["'\\]*$/,
);
/** More uses of variables than anybody writes into one command: from here on each counts as a command. */
const MOST_USES = 200;

/** Whether a command begins at `at`, or only a few words stand in front of it. */
function isAtCommand(text: string, at: number): boolean {
  const front = text.slice(Math.max(0, at - 300), at);
  const start = regExpMatchAll(front, COMMAND_START).at(-1);
  return isOnlyInFront(front.slice(start === undefined ? 0 : start.index + start[0].length));
}

/** The names that `text` uses, and whether it runs what they hold. */
function usesIn(text: string): ReadonlyMap<string, "runs" | "names"> {
  const uses = new Map<string, "runs" | "names">();
  const isTaken = takesText(text);
  let count = 0;
  for (const { 1: variable, 2: word, index } of regExpMatchAll(text, USE)) {
    if (word !== undefined) {
      if (!uses.has(word)) uses.set(word, "names");
      continue;
    }
    count += 1;
    const isRun = isTaken || count > MOST_USES || isAtCommand(text, index);
    if (isRun || !uses.has(variable!)) uses.set(variable!, isRun ? "runs" : "names");
  }
  return uses;
}

/** Programs that take a secret and run nothing of the project by themselves, as git does with its hooks. Any other one can. */
const KNOWN_PROGRAMS =
  " export cd ls pwd echo printf cat true sleep mkdir curl wget psql pg_dump pg_dumpall pg_restore createdb dropdb mysql mysqldump mysqladmin mariadb mongodump mongorestore redis-cli gpg openssl aws gcloud az ";
/** What stands in front of a program and starts it. */
const STARTS_PROGRAM = " env sudo command nohup time nice ";
/** A word of a command line, its quotes included. */
const SHELL_WORD = /(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s"'\\;|&<>()])+/y;
const isAssigning = regExpTester(/^[A-Za-z_]\w*\+?=/);
/** With one of these set, before a command or by `export`, a known name can start another program or read another file of settings. */
const isRedirecting = regExpTester(
  /^(?:\w*PATH|ENV|\w*HOME|\w*RC|(?:LD|DYLD|BASH|OPENSSL|XDG)_\w*|PROMPT_COMMAND|\w*(?:PAGER|EDITOR|VISUAL|CONF|CONFIG|CONFIG_FILE))\+?=/i,
);
/** A word behind a known program with which it runs something: a path, a command inside SQL, or an option that names a file or a program. */
const canStart = regExpTester(
  /(?:^|[\s"'=(|@])\.{0,2}\/(?!\/)|\\[!.a-z]|\b(?:system|source|program|engine|provider)\b|askpass|^["']?--?[\w-]*(?:file|config|options|program|command|script|eval|exec|init|pager|editor|plugin|engine|provider|load|defaults|photo)/i,
);
/** The short form of such an option: `psql -f run.sql`, `curl -sK run.cfg`. */
const namesFile = regExpTester(/^["']?-[A-Za-z]*f/);
const namesCurlFile = regExpTester(/^["']?-[A-Za-z]*K/);

/** Whether each command of `text` is a known program. False also where that is not sure. */
function startsOnlyKnown(text: string): boolean {
  if (text.includes("`") || text.includes("$(")) return false;
  let isStart = true;
  /** The next word is a file: `<` reads it, and a file for psql can hold commands. */
  let file: "" | "<" | ">" = "";
  let program = "";
  for (let at = 0; at < text.length; ) {
    const sign = text[at]!;
    if (" \t\r\n;|&<>()".includes(sign)) {
      // Behind `<(` and `>(` a command begins too.
      if (sign === "<" || (sign === ">" && file === "")) file = sign;
      else if ("\n;|&(".includes(sign)) {
        isStart = true;
        file = "";
      }
      const isCopy = "<>".includes(sign) && text[at + 1] === "&"; // `2>&1`
      if (isCopy) file = ">";
      at += isCopy ? 2 : 1;
      continue;
    }
    const word = matchAt(SHELL_WORD, text, at);
    if (word === undefined) return false;
    at += word.length;
    if (isRedirecting(word) || file === "<") return false;
    if (file !== "") file = "";
    else if (!isStart) {
      if (canStart(word) || (program === "curl" ? namesCurlFile : namesFile)(word)) return false;
    } else if (!isAssigning(word) && !STARTS_PROGRAM.includes(` ${word} `)) {
      if (!KNOWN_PROGRAMS.includes(` ${word} `)) return false;
      isStart = false;
      program = word;
    }
  }
  return true;
}

const EMPTY_VALUE = /=(?=[ \t])/g;
const isWordSign = regExpTester(/\w/);
/** Behind each `NAME= ` in front of a command: the value is empty there, and the next word is the program that runs. */
function behindEmptyValues(text: string): readonly number[] {
  return regExpMatchAll(text, EMPTY_VALUE).flatMap(({ index }) => {
    let from = index;
    while (index - from < 128 && isWordSign(text[from - 1] ?? "")) from -= 1;
    return from < index && isAtCommand(text, from) ? [index + 1] : [];
  });
}

/**
 * Where a card has to cut its text, so that no mask of a value in quotes hides a command from the person who says yes to it:
 * around a value that is run as a command, as in `TOKEN='…' sh -c "$TOKEN"`, and behind the first word of one that could be.
 */
function cutsOnCard(text: string, values: readonly QuotedValue[]): readonly number[] {
  const empty = behindEmptyValues(text);
  const long = values.filter(({ isLong }) => isLong);
  if (long.length === 0) return empty;
  const uses = usesIn(text);
  const canRun = runsText(text) || takesText(text);
  const isKnown = startsOnlyKnown(text);
  const cuts = long.flatMap(({ name, at, end, opening, value, isClosed, isOpening }) => {
    const from = at + opening.length;
    const use = uses.get(name);
    if (isClosed && isOpening && use === "runs") return [from, end];
    // Between '…' a shell and a program do not read a backslash alike, so its end is not sure.
    const isSure = isClosed && !(opening === "'" && value.includes("\\"));
    /** A program gets it, and not only a reader of a file or of a call. */
    const isGiven = name.startsWith("-") || text[at - 1] === "=";
    const isPlain =
      isSure &&
      use === undefined &&
      !canRun &&
      (isKnown || !isGiven) &&
      namesSecret(name) &&
      !holdsCommandEnd(value);
    return isPlain ? [] : [from + (regExpExec(FIRST_WORD, value)?.[0].length ?? 0)];
  });
  return [...cuts, ...empty].sort((a, b) => a - b);
}
// ── end of values in quotes ──

const SECRET_WORD = String.raw`(?:PASSPHRASE|PASSWORDS?|PASSWD|PWD|SECRET|TOKEN|API_?KEY|(?:ACCESS|PRIVATE|SECRET|AUTH)_?KEY|CREDENTIALS?)\d?`;
/**
 * A variable of a shell or of a `.env` file: capitals only, so that `password="Your new password"` in a program stays. A
 * passphrase is meant to be words.
 */
const VARIABLE = String.raw`(?:[A-Z0-9_]{0,128}${SECRET_WORD}|[A-Za-z0-9_.-]{0,128}[Pp]ass[Pp]hrase)`;
const OPTION = String.raw`--?(?:[a-z]+[-_])*(?:passwords?|passwd|passphrase|(?:api|access|secret|auth)[-_]?key|secret|token)`;
const LEADS: LeadsToValue = {
  before: [
    new RegExp(String.raw`(?<![A-Za-z0-9_.-])(${VARIABLE}|${OPTION})=`, "g"),
    new RegExp(String.raw`(?<![\w-])(${OPTION})[ \t]+`, "g"),
  ],
  inside: new RegExp(
    String.raw`(?<=(?:^|[\s,["'])(?:-e|--env|--build-arg|-E|export|env)(?:[ \t]+|=|\\{0,15}["'],[ \t]*)(\\{0,15}["']))(${VARIABLE})=(?![\s"'\\])`,
    "g",
  ),
};

/** Masks a secret in quotes to its end, `PASSPHRASE='correct horse battery'`: the other rules read one word. */
export function maskQuotedValues(text: string, mark: string): string {
  let out = "";
  let from = 0;
  for (const { at, end, opening, closing, value, isLong, isOpening } of quotedValues(text, LEADS)) {
    if (at < from || !isLong || !isOpening) continue;
    if (isStandIn(value) || isPlainValue(value) || isReferences(value)) continue;
    out += text.slice(from, at) + opening + mark + closing;
    from = end;
  }
  return out + text.slice(from);
}

/**
 * `text` as a person sees it who has to allow a command: masked piece by piece, so that no mask goes over the end of a
 * command, whatever stands around it. A character of a password, or a private key, can be read then; a hidden command would
 * be worse, and the path of a program can look like a line of a key. The cards of the chat do the same (shown-secrets.ts in
 * @omega/cli).
 */
export function maskByCommand(text: string, mask: (piece: string) => string): string {
  let shown = "";
  let from = 0;
  const ends = regExpMatchAll(text, COMMAND_END).map(({ index }) => index);
  const cuts = cutsOnCard(text, quotedValues(text, LEADS));
  for (const index of [...ends, ...cuts].sort((a, b) => a - b)) {
    shown += mask(text.slice(from, index));
    from = index;
  }
  return shown + mask(text.slice(from));
}

/** Whether `curl` or `wget` stands in the command line up to `at`, over lines that end in a backslash, at most 1,000 characters back. */
function isFetching(text: string, at: number): boolean {
  const from = Math.max(0, at - 1_000);
  let start = at;
  do start = text.lastIndexOf("\n", start - 1);
  while (start > from && text[start - 1] === "\\");
  const command = text.slice(Math.max(from, start + 1), at);
  const name = Math.max(command.lastIndexOf("curl"), command.lastIndexOf("wget"));
  return name !== -1 && isFetch(command.slice(Math.max(0, name - 1), name + 10));
}

/** Addresses that name an account by habit: `ssh://git@host`, `postgres://omega@db/app`. Elsewhere a lone name can be a token. */
const hasAccount = regExpTester(
  /^(?:ssh|sftp|(?:git|svn|hg)\+ssh|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?)$/i,
);
const isAccount = regExpTester(/^[a-z][a-z_-]{0,31}$/i);
/** Whether the `user:password` or `user` of an address tells no secret: an account, or a password that is a variable or a placeholder. */
export function isPlainUserinfo(scheme: string, userinfo: string): boolean {
  const colon = userinfo.indexOf(":");
  if (colon === -1)
    return (
      (hasAccount(scheme) && isAccount(userinfo)) ||
      userinfo === "git" ||
      isVariable(userinfo) ||
      isPlaceholder(userinfo)
    );
  const password = userinfo.slice(colon + 1);
  return isVariable(password) || isPlaceholder(password);
}
