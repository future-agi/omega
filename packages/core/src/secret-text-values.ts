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
/** A mark, and behind it a line break or a tab as JSON writes it, or the name of the next secret: the value has ended there. */
const endsInMark = regExpTester(
  /^\[redacted(?:-key|-jwt| private key|:sha256:[0-9a-f]+|:secret\.[a-z-]+)?\](?:\\+[nrt]|[\w.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|_pass|passphrase|key|credential|token|authorization)[\w.-]{0,64}(?:\\{0,7}["'])?[:=])/i,
);
/** Where `value` ends without the backslashes at its end: they belong to the quote that follows, and JSON does not parse without them. */
function endBeforeSlashes(value: string, end = value.length): number {
  let at = end;
  while (at > 0 && value[at - 1] === "\\") at -= 1;
  return at;
}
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
  // A mark that stands there stays, and what is stuck to it goes, but not the next line.
  const done = regExpExec(MARK, value!)?.[0] ?? "";
  return isStandIn(value!.slice(done.length)) || endsInMark(value!)
    ? match
    : match.slice(0, start) + done + mark + value!.slice(endBeforeSlashes(value!)) + after!;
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
      const end = endBeforeSlashes(value, valueEnd(before, value));
      if (endsInMark(value)) return match;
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
      const password = value.slice(0, endBeforeSlashes(value, valueEnd(option, value)));
      // With no password the key stands as the name: `curl -u KEY:`.
      const isKey = password === "" && user.length >= 16 && isReal(user);
      if ((!isKey && isStandIn(password)) || !isFetching(whole, at)) return match;
      const name = isKey ? `${option}${mark}:` : `${option}${user}:${mark}`;
      return name + value.slice(password.length);
    },
  );
  return masked(out, PASSWORD_OPTION, (value) => !isStandIn(value));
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
  for (const { index } of regExpMatchAll(text, COMMAND_END)) {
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

const KEY_MARK = String.raw`\[redacted(?:-key|-jwt|:sha256:[0-9a-f]+|:secret\.[a-z-]+)?\]`;
/** The names that the detector of named values reads (untrusted-tool-result-screen-base-floor-detectors.ts), and `passphrase`. */
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]{0,128}(?:secret|passw(?:or)?d|passwd|pwd|pass[_-]?phrase|(?:api|access|private|auth)[_-]?key|credential|tokens?(?![a-z])|_tokens?)[A-Za-z0-9_.-]{0,128}`;
const SIGN = String.raw`${KEY_MARK}|\$(?!\()|[^\s"'\`\\,;()[\]{}<>|$&]`;
/**
 * A secret's name with `:` or `=`, or an option, and a value with a mark in it: in quotes, behind `: ` or `= `, or as a shell writes it,
 * where `&` ends it. A value that begins with a secret's name itself, `Token token=[redacted]`, is left to that name.
 */
const MARKED_VALUE = new RegExp(
  String.raw`(?<![A-Za-z0-9_.-])(${SECRET_NAME})((?:\\?["'])?[ \t]{0,16}[:=]\s{0,16}|[ \t]{1,16})(?=(?:\\?["'\`])?[^\s"'\`\\]{0,256}?\[redacted)(?!(?:\\?["'\`])?${SECRET_NAME}[:=])` +
    String.raw`(?:(\\?["'\`])([^\s"'\`\\]+)|(?<=:\s{0,16}|=\s{1,16})((?:${SIGN}|&)+)|((?:${SIGN})+))`,
  "gi",
);
const firstMark = new RegExp(KEY_MARK, "i");
/** `credential_file`, `secretName`: the value says where the secret is. */
const namesAPlace = regExpTester(/(?:name|id|path|file|ref|arn|url|limit)$/i);
/** `$HOME/…`, `~/…`, `./…`, `/srv/…`: a place, and `${NAME:?say what to do}`. */
const beginsAPlace = regExpTester(/^[$~./]/);
const isSeparator = regExpTester(/[:=]/);
/** What an AWS signature has behind the id of a key: a day, a region and a service. */
const isSignatureScope = regExpTester(/^\/\d{8}\//);

/**
 * What is left of a value behind a secret's name when a rule took only a part of it: `API_KEY="[redacted]:more"`. A key that is known
 * by its form ends where the form ends, and the value may go on. Has to run last: it takes signs only, so that whatever is hidden
 * already stays hidden, and a name that it takes with a broken quote has no secret behind it any longer.
 */
export function maskAroundMarks(text: string): string {
  if (regExpExec(firstMark, text) === null) return text;
  return regExpReplace(
    text,
    MARKED_VALUE,
    (
      match,
      name: string,
      between: string,
      quote = "",
      quoted: string | undefined,
      long: string | undefined,
      short: string | undefined,
    ) => {
      // Behind a space only an option has its value: in `grep token src/…` the next word is one of its own.
      if (namesAPlace(name) || (!isSeparator(between) && !name.startsWith("-"))) return match;
      const value = quoted ?? long ?? short!;
      const end = quoted === undefined ? value.length : valueEnd(between + quote, value);
      const whole = value.slice(0, end);
      const mark = regExpExec(firstMark, whole);
      if (mark === null || mark[0] === whole || endsInMark(whole)) return match;
      const front = whole.slice(0, mark.index);
      const rest = whole.slice(mark.index + mark[0].length);
      if (beginsAPlace(front) || front.includes("://")) return match;
      if (front === "" && isSignatureScope(rest)) return match;
      return name + between + quote + mark[0] + value.slice(end);
    },
  );
}

// Where a secret ends that stands in quotes behind its name, as a variable or an option of a command. It is read as a shell reads it.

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
/**
 * Only names of other values and commands that fetch one, such as `$HOST:$PORT` or `$(cat file)`. Each text can be read in one way
 * only: a name goes as far as its letters go, and `$$` is a value of its own.
 */
const isReferences = regExpTester(
  /^(?:\$\w+(?!\w)|\$\$|\$\{\w+(?::-\w*)?\}|\$\{\{[^{}"']*\}\}|\$\((?:[^()"']|"[^"]*"|'[^']*')*\)|`[^`]*`|[\s:/@._-])+$/,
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
      else if (top !== undefined && top.sign !== "(" && depth <= top.depth)
        continue; // a sign in the text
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

/** What stands in front of a command: the end of another one, or a program that runs a text. */
const COMMAND_START =
  /[;|&({`\r\n]|(?:^|[ \t])(?:-\w*c|-e|--eval|eval|exec|source|iex|invoke-expression)[ \t]+/gi;
const isOnlyInFront = regExpTester(
  /^[\s"'\\]*(?:(?:[A-Za-z_]\w*=[^\s"']*|!|then|do|else|export|sudo|command|nohup|time|env|nice)[ \t]+)*["'\\]*$/,
);
/** Whether a command begins at `at`, or only a few words stand in front of it. */
function isAtCommand(text: string, at: number): boolean {
  const front = text.slice(Math.max(0, at - 300), at);
  const start = regExpMatchAll(front, COMMAND_START).at(-1);
  return isOnlyInFront(front.slice(start === undefined ? 0 : start.index + start[0].length));
}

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

/**
 * The name of another secret at the end of a value, where quotes are broken: the quote behind it is not the end of this value, and what
 * follows belongs to that name.
 */
const ENDS_IN_NAME =
  /(?<![\w-])-{0,2}[\w-]{0,128}(?:keys?|secrets?|tokens?|pass|passwords?|phrases?|passwd|pwd|authorization|credentials?)[\w-]{0,64}(?:\\{0,15}["'])?[ \t]*([:=]?)[ \t]*(?:\\{0,15}["'])?(?:(?:bearer|basic|digest|token|api-?key|negotiate)[ \t]+)?$/i;
/** Something follows that is no end of a word, or the sign between a name and its value. */
const goesOn = regExpTester(/^(?:[^\s,;)}\]|&>+]|[ \t]{1,20}[:=])/);
/** Where that name begins; a mask of the value ends in front of it. */
function nextNameIn(text: string, { at, end, opening, value }: QuotedValue): number | undefined {
  const found = regExpExec(ENDS_IN_NAME, value.slice(-300));
  if (found === null || (found[1] === "" && !goesOn(text.slice(end, end + 24)))) return undefined;
  return at + opening.length + value.length - found[0].length;
}

/** A command in a value has to be read, `<your key>` says what to fill in, and where a mark stands in it somebody has looked already. */
const isReadByRules = regExpTester(/\$\(|`|\[redacted|^<[^<>]{1,80}>$/i);

/** Masks each secret in quotes to its end. The rules read one word. */
function maskQuotedValues(text: string, mark: string): string {
  let out = "";
  let from = 0;
  for (const quoted of quotedValues(text, LEADS)) {
    const { at, end, opening, closing, value, isLong, isOpening } = quoted;
    if (at < from || !isLong || !isOpening) continue;
    if (isReadByRules(value) || isStandIn(value) || isPlainValue(value) || isReferences(value))
      continue;
    const next = nextNameIn(text, quoted);
    out += text.slice(from, at) + opening + mark + (next === undefined ? closing : "");
    from = next ?? end;
  }
  return out + text.slice(from);
}

/** `text` through `rules`, with each secret in quotes masked to its end in front of them, and never less than the rules alone mask. */
export function withWholeValues(
  text: string,
  mark: string,
  rules: (text: string) => string,
): string {
  const plain = rules(text);
  const masked = maskQuotedValues(text, mark);
  if (masked === text) return plain;
  return neverLess(text, plain, rules(masked), (line) => withWholeValues(line, mark, rules));
}

const ANY_WORD = /[\p{L}\p{N}_]+/gu;
function wordsOf(text: string): ReadonlyMap<string, number> {
  const words = new Map<string, number>();
  for (const { 0: word } of regExpMatchAll(text, ANY_WORD))
    words.set(word, (words.get(word) ?? 0) + 1);
  return words;
}

/** Tells whether a masked form of `text` shows a word of it that `plain` hides. */
export function showsMoreThan(text: string, plain: string): (masked: string) => boolean {
  const all = wordsOf(text);
  const left = wordsOf(plain);
  return (masked) => {
    for (const [word, count] of wordsOf(masked)) {
      const known = left.get(word) ?? 0;
      if (count > known && word !== "redacted" && (all.get(word) ?? 0) > known) return true;
    }
    return false;
  };
}

/**
 * `whole`, in which each secret in quotes is masked to its end, unless it shows a word of `text` that `plain` hides, the text after the
 * rules alone. Quotes can be broken or cut off, and then the line stays as the rules leave it. It has to stand around all the steps
 * that make a text: one step can take the name of a secret that a later one would have known.
 */
export function neverLess(
  text: string,
  plain: string,
  whole: string,
  maskLine: (line: string) => string,
): string {
  if (whole === plain) return plain;
  const showsMore = showsMoreThan(text, plain);
  if (!showsMore(whole)) return whole;
  const lines = text.split("\n");
  if (lines.length === 1) return plain;
  const byLine = lines.map(maskLine).join("\n");
  return showsMore(byLine) ? plain : byLine;
}
