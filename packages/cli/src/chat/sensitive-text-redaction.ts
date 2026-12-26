import { regExpExec, regExpMatchAll, regExpReplace, regExpTest, regExpTester } from "../own-fields.js";
import { credentialAssignmentIsProse } from "./credential-assignment-context.js";
import { credentialValueMustBeHidden, looksLikeSecretValue } from "./credential-value.js";
import { ANY_KEY } from "../secret-key-starts.js";
import { countAddedRedactionSpans } from "./terminal-text-sanitizer.js";

interface RedactionRule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly replace: string;
  /** When set, a match is kept verbatim unless the VALUE itself must be hidden. */
  readonly valueGated?: boolean;
}

const CREDENTIAL_REDACTION_RULES: readonly RedactionRule[] = [
  {
    name: "bearer-token",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
    replace: "Bearer [redacted]",
  },
  {
    name: "jwt",
    pattern: /\beyJ(?<!\beyJ[A-Za-z0-9_-]*?eyJ)[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replace: "[redacted-jwt]",
  },
  // Every whole key that Omega knows, before the shorter forms below could take a piece of it.
  { name: "known-key", pattern: new RegExp(ANY_KEY, "g"), replace: "[redacted-key]" },
  {
    // OpenAI/Anthropic, GitHub, Slack, AWS access-key, Google API/OAuth prefixes.
    name: "known-key-prefix",
    pattern:
      /(?<![A-Za-z0-9])(?:sk-(?:ant|proj|svcacct|or-v1)-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|ya29\.(?:[a-z]\.)?[0-9A-Za-z_-]+)(?![A-Za-z0-9])/g,
    replace: "[redacted-key]",
  },
  {
    // `token=…`, `api_key: "…"`, `"client_secret":"…"`, `PASSWORD=…` — redact the VALUE, keep the key.
    // M10K-011 — exclude backtick `` so inline Markdown code fences are never eaten.
    name: "credential-assignment",
    valueGated: true,
    pattern:
      /(?=\w)(?<!\w-*)(?=[\w-]*?(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential))([\w-]*)["']?[^\S\r\n]*[:=][^\S\r\n]*["']?(?:(?<=authorization["']?[^\S\r\n]*[:=][^\S\r\n]*["']?)(?:basic|digest|token|api-?key|negotiate)[^\S\r\n]+(?=[^\s"']*[\d=+/]|[^\s"']{8}))?(?:(?!\\["'])[^\s"'`,}{])+/gi,
    replace: "$1=[redacted]",
  },
  {
    // The same assignment after a tool result or argv has been JSON-stringified.
    name: "escaped-credential-assignment",
    valueGated: true,
    pattern:
      /(?=\w)(?<!\w-*)(?=[\w-]*?(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential))([\w-]*)\\?["']?[^\S\r\n]*[:=][^\S\r\n]*\\?["']?(?:(?<=authorization\\?["']?[^\S\r\n]*[:=][^\S\r\n]*\\?["']?)(?:basic|digest|token|api-?key|negotiate)[^\S\r\n]+(?=[^\s"']*[\d=+/]|[^\s"']{8}))?[^\s\\"'`,}{]+/gi,
    replace: "$1=[redacted]",
  },
  {
    // Command receipts frequently preserve argv (--api-key VALUE) instead of key/value syntax.
    name: "credential-argument",
    valueGated: true,
    pattern:
      /(?<![\w-])(?=--?[\w-]*?(?:api[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|access[_-]?keys?|private[_-]?keys?|client[_-]?secret|credential))(--?[\w-]*[^\S\r\n]+)[^\s]+/gi,
    replace: "$1[redacted]",
  },
];

const HOME_PATH_REDACTION_RULES: readonly RedactionRule[] = [
  { name: "home-path-unix", pattern: /(?:\/Users\/|\/home\/)[^/\s:"']+/g, replace: "~" },
  { name: "home-path-windows", pattern: /[A-Za-z]:\\Users\\[^\\/\s:"']+/g, replace: "~" },
];

/**
 * Ordered free-text redaction rules shared by local diagnostics and feedback exports.
 * Kept in a zero-side-effect leaf module (no config/disk/runtime imports) so lightweight guards load cleanly.
 */
const REDACTION_RULES: readonly RedactionRule[] = [
  ...CREDENTIAL_REDACTION_RULES,
  ...HOME_PATH_REDACTION_RULES,
];

/** The human-readable names of the redaction rules (for the export's redaction receipt). */
export const REDACTION_RULE_NAMES: readonly string[] = REDACTION_RULES.map((rule) => rule.name);

const SEPARATED_ASSIGNMENT_PREFIX_RE = /^\\?["']?[^\S\r\n]*[:=][^\S\r\n]*\\?["']?/u;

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

const SECRET_NAME = String.raw`(?:(?:api|access|private|auth)[_-]?keys?|secret|tokens?|passwords?|pass[_-]?phrases?|passwd|pwd|authorization|credential)`;
const LEADS: LeadsToValue = {
  before: [
    new RegExp(
      String.raw`(?=\w)(?<!\w-*)(?=[\w-]*?${SECRET_NAME})([\w-]*)(?:\\{0,15}["'])?[^\S\r\n]*[:=][^\S\r\n]*`,
      "gi",
    ),
    new RegExp(String.raw`(?<![\w-])(?=--?[\w-]*?${SECRET_NAME})(--?[\w-]*)[^\S\r\n]+`, "gi"),
  ],
  inside: new RegExp(
    String.raw`(?<=(?:^|[\s,["'])(?:-e|--env|--build-arg|-E|export|env)(?:[ \t]+|=|\\{0,15}["'],[ \t]*)(\\{0,15}["']))(?=[\w-]*?${SECRET_NAME})([\w-]+)=(?![\s"'\\])`,
    "gi",
  ),
};
const isMark = regExpTester(/^\[redacted[\w-]*\]$/iu);
const HEADER_KIND = /^(?:bearer|basic|digest|token|api-?key|negotiate)(?:\s+|$)/iu;

/** Where a card has to cut `text` before its secrets are masked ({@link cutsOnCard}). */
export function secretCutsOnCard(text: string): readonly number[] {
  return cutsOnCard(text, quotedValues(text, LEADS));
}

/** The rules, and in front of them each secret in quotes to its end: the rules read one word. */
function applyRedactionRules(
  text: string,
  rules: readonly RedactionRule[],
  isStandIn?: (value: string) => boolean,
): string {
  let out = "";
  let from = 0;
  for (const { at, end, opening, closing, value, isLong, isOpening } of quotedValues(text, LEADS)) {
    if (at < from || !isOpening) continue;
    // Whole as it stands: the rules would take the quote in front of a mark, and half of `$(cat file)`.
    const isKept = (opening !== "" && isMark(value)) || (isLong && isReferences(value));
    // `Bearer <token>`: the word for the kind of a header is no part of the secret, and a stand-in behind it is none.
    const secret = regExpReplace(value, HEADER_KIND, "");
    const isHidden =
      isLong && secret !== "" && credentialValueMustBeHidden(secret) && isStandIn?.(secret) !== true;
    if (!isKept && !isHidden) continue;
    out += applyRules(text.slice(from, at), rules, isStandIn);
    out += isKept ? text.slice(at, end) : `${opening}[redacted]${closing}`;
    from = end;
  }
  return out + applyRules(text.slice(from), rules, isStandIn);
}

function applyRules(text: string, rules: readonly RedactionRule[], isStandIn?: (value: string) => boolean): string {
  let out = text;
  for (const rule of rules) {
    out =
      rule.valueGated !== true
        ? regExpReplace(out, rule.pattern, rule.replace)
        : regExpReplace(
            out,
            rule.pattern,
            (match: string, key: string, offset: number, whole: string) => {
              const separatorAndValue = match.slice(match.indexOf(key) + key.length);
              // OCI/Docker image refs precede the repo segment with `/` and attach a tag/digest with `:`.
              if (offset > 0 && whole[offset - 1] === "/" && separatorAndValue.startsWith(":"))
                return match;
              const value = regExpReplace(separatorAndValue, SEPARATED_ASSIGNMENT_PREFIX_RE, "");
              if (!credentialValueMustBeHidden(value) || isStandIn?.(value) === true) return match;
              const prose = credentialAssignmentIsProse({
                before: whole.slice(0, offset),
                separatorAndValue,
                after: whole.slice(offset + match.length),
              });
              if (prose && !looksLikeSecretValue(value)) return match;
              const placeholder = rule.replace.indexOf("$1");
              return placeholder >= 0
                ? `${rule.replace.slice(0, placeholder)}${key}${rule.replace.slice(placeholder + 2)}`
                : rule.replace;
            },
          );
  }
  return out;
}

/**
 * Strip credentials and home-path usernames from one free-text field. Deterministic and pure — the
 * one place redaction is defined for the ledger recorder and feedback-pack export.
 */
export function redactSensitiveText(text: string): string {
  return regExpReplace(
    applyRedactionRules(text, REDACTION_RULES),
    URL_PASSWORD_RE,
    (match: string, before: string, password: string) =>
      regExpTest(PASSWORD_STAND_IN_RE, password) ? match : `${before}:[redacted]@`,
  );
}

/**
 * The password in an address, such as `postgres://user:password@host/db` or `redis://:password@host`. Who and where stay to be read. It
 * ends at the last `@` before the path, because a password can have one, and never goes on over a quotation mark.
 */
const URL_PASSWORD_RE =
  /\b([a-z](?<!\b[a-z][a-z0-9+.-]*?\b[a-z])[a-z0-9+.-]*:\/\/[^\s/@:?#"'<>\\]*):([^\s/?#"'<>\\]+)@/gi;
/** What only stands for a password: a variable, a place to fill in, or a mark that hides one already. */
const PASSWORD_STAND_IN_RE = /^(?:\$\{?\w+\}?|\$\(\w+\)|%\w+%|\{+\w+\}+|\*+|\[redacted[^\]]*\])$/iu;

const URL_USERINFO_REDACT_RE = /\b([a-z](?<!\b[a-z][a-z0-9+.-]*?\b[a-z])[a-z0-9+.-]*):\/\/[^\s/@:]*:[^\s/@]+@/gi;
/** `~/.omega/kept/` holds the person's own files (kept-files.ts): they have to read where. */
const SENSITIVE_LOCAL_PATH_REDACT_RE =
  /(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.?(?:aws|config|credentials)|\.omega\/(?!kept\/)[^\s:]+|\.config\/[^\s:]+|\.ssh\/[^\s:]+)/g;

/** What stands in place of a path such as `~/.ssh/id_rsa`. */
export const HIDDEN_PATH = "[redacted-local-path]";

/** For what leaves the screen: credentials, home paths, URL userinfo, and sensitive local paths. A value that `isStandIn` accepts stays. */
export function redactVisibleCredentialAndPathText(value: string, isStandIn?: (value: string) => boolean): string {
  return regExpReplace(
    withoutUserinfo(applyRedactionRules(value, REDACTION_RULES, isStandIn), isStandIn),
    SENSITIVE_LOCAL_PATH_REDACT_RE,
    HIDDEN_PATH,
  );
}

/** Redaction for the screen: mask credential values and URL userinfo only, never target/home paths. A value that `isStandIn` accepts stays. */
export function redactShownText(value: string, isStandIn?: (value: string) => boolean): string {
  return withoutUserinfo(applyRedactionRules(value, CREDENTIAL_REDACTION_RULES, isStandIn), isStandIn);
}

/** The same for a card that a person answers: a secret in quotes that can be a command, such as `TOKEN='…' sh -c "$TOKEN"`, is not hidden. */
export function redactApprovalVisibleText(value: string, isStandIn?: (value: string) => boolean): string {
  let shown = "";
  let from = 0;
  for (const cut of [...secretCutsOnCard(value), value.length]) {
    shown += redactShownText(value.slice(from, cut), isStandIn);
    from = cut;
  }
  return shown;
}

/** The user and password of an address, unless the password only stands for one: `://$USER:$PASS@`. */
function withoutUserinfo(text: string, isStandIn?: (value: string) => boolean): string {
  return regExpReplace(text, URL_USERINFO_REDACT_RE, (match: string, scheme: string) =>
    isStandIn?.(match.slice(match.indexOf(":", scheme.length + 3) + 1, -1)) === true ? match : `${scheme}://[redacted]@`,
  );
}

/** Redact `value` for approval-card display and return how many spans were newly masked. */
export function redactApprovalTextWithCount(value: string): {
  readonly text: string;
  readonly maskedSpans: number;
} {
  const text = redactApprovalVisibleText(value);
  const counted = countAddedRedactionSpans(value, text);
  return { text, maskedSpans: text !== value && counted === 0 ? 1 : counted };
}
