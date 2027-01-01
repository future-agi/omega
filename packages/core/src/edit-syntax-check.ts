/**
 * A quick look at an edited file for damage the edit itself did: a bracket or string left open, Python indentation that
 * no longer fits, JSON that no longer parses, a leftover conflict marker.
 *
 * It reads the two texts and nothing else: no file, no process, no code of the project. It is no compiler, so it speaks
 * only when the text before the edit passes the same check and the text after it does not. A file it cannot follow fails
 * both times and is left alone. Messages hold no text of the file besides a bracket or quote.
 */
import type { JsonObject } from "./types.js";

/** What an edit broke, at the 1-based line of the edited file where it shows. */
export interface SyntaxProblem {
  readonly line: number;
  readonly message: string;
}

/** A problem by its place in the text; the line is counted only for the one that is reported. */
interface Found {
  readonly at: number;
  readonly message: string;
}

type Check = (text: string) => Found | undefined;

/** Longer files are not looked at. */
const MAX_CHARS = 1_000_000;

/** The first problem in `after` that `before` did not have, or undefined. `before` is empty for a new file. */
export function introducedSyntaxProblem(
  path: string,
  before: string,
  after: string,
): SyntaxProblem | undefined {
  if (before.length > MAX_CHARS || after.length > MAX_CHARS) return undefined;
  for (const check of [conflictMarker, checkFor(path)]) {
    const found = check?.(after);
    if (found === undefined || (before.trim() !== "" && check?.(before) !== undefined)) continue;
    return { line: lineAt(after, found.at), message: found.message };
  }
  return undefined;
}

function lineAt(text: string, at: number): number {
  let line = 1;
  for (let next = text.indexOf("\n"); next !== -1 && next < at; next = text.indexOf("\n", next + 1))
    line += 1;
  return line;
}

const OPENERS = new Map([
  [")", "("],
  ["]", "["],
  ["}", "{"],
]);

interface Open {
  readonly bracket: string;
  readonly at: number;
}

const neverClosed = ({ bracket, at }: Open): Found => ({
  at,
  message: `"${bracket}" opened here is never closed`,
});

/** Closes the innermost bracket with `closer`, or says why it does not fit. */
function close(open: Open[], closer: string, at: number, text: string): Found | undefined {
  const last = open.at(-1);
  if (last === undefined) return { at, message: `"${closer}" has no opening bracket` };
  if (last.bracket !== OPENERS.get(closer))
    return {
      at,
      message: `"${closer}" does not close "${last.bracket}" from line ${lineAt(text, last.at)}`,
    };
  open.pop();
  return undefined;
}

// ── Any text ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** All three markers of a merge conflict, in order. One alone can be ordinary text. */
const conflictMarker: Check = (text) => {
  const start = /^<{7} /mu.exec(text)?.index;
  if (start === undefined) return undefined;
  const middle = /^={7}\r?$/mu.exec(text.slice(start))?.index;
  if (middle === undefined || !/^>{7} /mu.test(text.slice(start + middle))) return undefined;
  return { at: start, message: "a merge conflict marker is left in the file" };
};

// ── JSON ────────────────────────────────────────────────────────────────────────────────────────────────────────────

const json: Check = (text) => {
  const body = text.replace(/^\u{FEFF}/u, "");
  try {
    JSON.parse(body);
    return undefined;
  } catch (error) {
    // The engine's own message quotes the file, so only its position is used.
    const position = /position (\d+)/u.exec(error instanceof Error ? error.message : "")?.[1];
    const at = position === undefined ? body.trimEnd().length : Number(position);
    return { at: at + text.length - body.length, message: "the file is no longer valid JSON" };
  }
};

// ── Python ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Columns of an indentation with tabs of eight and of one: Python refuses a file where the two disagree. */
const pythonColumns = (indent: string) => ({
  wide: [...indent].reduce(
    (columns, char) => (char === "\t" ? columns + 8 - (columns % 8) : columns + 1),
    0,
  ),
  narrow: indent.length,
});

const python: Check = (text) => {
  const open: Open[] = [];
  const blocks = [{ wide: 0, narrow: 0 }];
  let blockExpectedAt: number | undefined; // where the line stands whose ":" must be followed by a block
  let isNewStatement = true;
  let at = 0;
  while (at < text.length) {
    const end = endOfLine(text, at);
    if (isNewStatement) {
      const indent = /^[ \t\f]*/u.exec(text.slice(at, end))?.[0] ?? "";
      const first = text[at + indent.length];
      if (at + indent.length >= end || first === "#" || first === "\r") {
        at = end + 1; // an empty line or a comment has no indentation of its own
        continue;
      }
      const depth = pythonColumns(indent.replace(/^.*\f/u, ""));
      const problem = pythonIndent(blocks, depth, blockExpectedAt !== undefined, at);
      if (problem !== undefined) return problem;
      blockExpectedAt = undefined;
    }
    const start = at;
    let last = "";
    let isContinued = false;
    while (at < end) {
      const char = text[at] ?? "";
      if (char === "#") break;
      if (char === '"' || char === "'") {
        const closed = endOfPythonString(text, at);
        if (closed === undefined) return { at, message: "a string opened here is never closed" };
        at = closed;
        last = char;
        // A string of several lines ends further down; the statement goes on there.
        if (at > end) break;
        continue;
      }
      if (char === "\\" && (at + 1 === end || (at + 2 === end && text[at + 1] === "\r")))
        isContinued = true;
      else if ("([{".includes(char)) open.push({ bracket: char, at });
      else if (OPENERS.has(char)) {
        const problem = close(open, char, at, text);
        if (problem !== undefined) return problem;
      }
      if (char.trim() !== "") last = char;
      at += 1;
    }
    if (at > end) {
      isNewStatement = false;
      continue;
    }
    isNewStatement = open.length === 0 && !isContinued;
    if (isNewStatement && last === ":") blockExpectedAt = start;
    at = end + 1;
  }
  const unclosed = open.at(-1);
  if (unclosed !== undefined) return neverClosed(unclosed);
  return blockExpectedAt === undefined ? undefined : { at: blockExpectedAt, message: NO_BLOCK };
};

const NO_BLOCK = 'an indented block is missing after the ":"';

/** Enters or leaves blocks for a statement at `depth`, as Python does, or says why it cannot stand there. */
function pythonIndent(
  blocks: { wide: number; narrow: number }[],
  depth: { readonly wide: number; readonly narrow: number },
  isBlockExpected: boolean,
  at: number,
): Found | undefined {
  const mixed = { at, message: "the indentation mixes tabs and spaces" };
  const current = blocks.at(-1) ?? { wide: 0, narrow: 0 };
  if (depth.wide > current.wide) {
    if (depth.narrow <= current.narrow) return mixed;
    if (!isBlockExpected)
      return { at, message: "the line is indented, but no block starts above it" };
    blocks.push(depth);
    return undefined;
  }
  if (isBlockExpected) return { at, message: NO_BLOCK.replace("after", "before this line, after") };
  while (depth.wide < (blocks.at(-1)?.wide ?? 0)) blocks.pop();
  const outer = blocks.at(-1) ?? { wide: 0, narrow: 0 };
  if (depth.wide !== outer.wide) return { at, message: "the indentation fits no block above it" };
  return depth.narrow === outer.narrow ? undefined : mixed;
}

/** Where a Python string that starts at `at` ends, or undefined when it does not. */
function endOfPythonString(text: string, at: number): number | undefined {
  const quote = text[at] ?? "";
  const triple = quote.repeat(3);
  return text.startsWith(triple, at)
    ? endOfQuoted(text, at + 3, triple, { isMultiline: true })
    : endOfQuoted(text, at + 1, quote, {});
}

// ── Languages with braces ───────────────────────────────────────────────────────────────────────────────────────────

interface Braces {
  /** Strings that end on their line, unless `multiline` names the quote as well. */
  readonly quotes: readonly string[];
  readonly multiline?: readonly string[];
  /** Quotes without escapes: everything up to the next one belongs to them. */
  readonly raw?: readonly string[];
  /** `'` starts a single character, or something else that has no end: a lifetime, a label, a digit separator. */
  readonly hasCharacters?: true;
  readonly lineComment?: "//";
  readonly hasNestedComments?: true;
  /** `#if` and its kind on lines of their own. */
  readonly hasDirectives?: true;
  /** Regular expressions and template strings. */
  readonly isScript?: true;
  /** Text can stand between tags, where a quote or a closing bracket is only text. */
  readonly hasMarkup?: true;
  /** Raw strings that end where a delimiter of their own stands. */
  readonly rawStrings?: "C++" | "C#" | "Rust";
}

const TYPED_SCRIPT: Braces = { quotes: ['"', "'"], lineComment: "//", isScript: true };
const SCRIPT: Braces = { ...TYPED_SCRIPT, hasMarkup: true };
const C: Braces = { quotes: ['"'], hasCharacters: true, lineComment: "//", hasDirectives: true };
const CPP: Braces = { ...C, rawStrings: "C++" };
const JVM: Braces = { quotes: ['"'], multiline: ['"""'], hasCharacters: true, lineComment: "//" };

const BRACES = new Map<string, Braces>([
  ...["ts", "mts", "cts"].map((name) => [name, TYPED_SCRIPT] as const),
  ...["js", "mjs", "cjs", "jsx", "tsx"].map((name) => [name, SCRIPT] as const),
  ...["c", "h"].map((name) => [name, C] as const),
  ...["cc", "cpp", "cxx", "hh", "hpp"].map((name) => [name, CPP] as const),
  ["java", JVM],
  ["kt", { ...JVM, hasNestedComments: true }],
  [
    "swift",
    {
      quotes: ['"'],
      multiline: ['"""'],
      lineComment: "//",
      hasNestedComments: true,
      hasDirectives: true,
    },
  ],
  ["cs", { ...JVM, hasDirectives: true, rawStrings: "C#" }],
  ["go", { quotes: ['"'], raw: ["`"], hasCharacters: true, lineComment: "//" }],
  [
    "rs",
    {
      quotes: ['"'],
      multiline: ['"'],
      hasCharacters: true,
      lineComment: "//",
      hasNestedComments: true,
      rawStrings: "Rust",
    },
  ],
  ["css", { quotes: ['"', "'"] }],
]);

/** One character between quotes: plain, escaped, or by its number. */
const CHARACTER = /'(?:\\(?:u\{[0-9a-fA-F_]{1,8}\}|[^\n][0-9a-fA-F]{0,8})|[^\\'\n])'/uy;
/** What can stand right before a character's quote as part of it. */
const CHARACTER_PREFIX = /(?:^|[^\p{L}\p{N}_])(?:L|u8?|U|b)$/u;
const WORD = /[\p{L}\p{N}_]/u;
/** After one of these, `/` starts a regular expression; after anything else it divides. */
const BEFORE_REGEX =
  /(?:^|=>|[(,=:[!&|?{;+\-*%~^]|\b(?:return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await))$/u;

const TEMPLATE = "${";

function braces(rules: Braces): Check {
  return (text) => {
    const open: Open[] = [];
    let at = 0;
    let codeEnd = 0; // past the last code that is neither blank nor a comment
    const pass = (end: number) => {
      at = end;
      codeEnd = end;
    };
    while (at < text.length) {
      const char = text[at] ?? "";
      const next = text[at + 1];
      if (char.trim() === "") {
        at += 1;
        continue;
      }
      if (
        char === "/" &&
        next === "/" &&
        rules.lineComment !== undefined &&
        !(rules.hasMarkup && text[at - 1] === ":")
      ) {
        at = endOfLine(text, at);
        continue;
      }
      if (char === "/" && next === "*") {
        const end = endOfComment(text, at, rules.hasNestedComments === true);
        if (end === undefined) return { at, message: "a comment opened here is never closed" };
        at = end;
        continue;
      }
      if (char === "/" && rules.isScript) {
        const canStart = BEFORE_REGEX.test(text.slice(Math.max(0, codeEnd - 40), codeEnd));
        pass((canStart ? endOfRegex(text, at) : undefined) ?? at + 1);
        continue;
      }
      if (
        char === "#" &&
        rules.hasDirectives &&
        isFirstOnLine(text, at) &&
        DIRECTIVES.has(directiveAt(text, at))
      ) {
        at = endOfDirective(text, at);
        continue;
      }
      const string = endOfString(text, at, rules);
      if (string === "open") return { at, message: "a string opened here is never closed" };
      if (string !== undefined) {
        pass(string);
        continue;
      }
      if (char === "`" && rules.isScript) {
        const end = endOfTemplatePart(text, at + 1);
        if (end === undefined)
          return { at, message: "a template string opened here is never closed" };
        if (text[end - 1] === "{") open.push({ bracket: TEMPLATE, at });
        pass(end);
        continue;
      }
      if (char === "}" && open.at(-1)?.bracket === TEMPLATE) {
        const template = open.pop();
        const end = endOfTemplatePart(text, at + 1);
        if (end === undefined)
          return {
            at: template?.at ?? at,
            message: "a template string opened here is never closed",
          };
        if (text[end - 1] === "{") open.push({ bracket: TEMPLATE, at: template?.at ?? at });
        pass(end);
        continue;
      }
      if (char === "(" || char === "[" || char === "{") open.push({ bracket: char, at });
      else if (OPENERS.has(char)) {
        const problem = close(open, char, at, text);
        // Between tags, "1) first" is text. A brace never is.
        if (problem !== undefined && !(rules.hasMarkup && char !== "}")) return problem;
      }
      pass(at + 1);
    }
    const unclosed = open.at(-1);
    return unclosed === undefined ? undefined : neverClosed(unclosed);
  };
}

const endOfLine = (text: string, at: number): number => {
  const end = text.indexOf("\n", at);
  return end === -1 ? text.length : end;
};

function endOfComment(text: string, start: number, isNested: boolean): number | undefined {
  if (!isNested) {
    const end = text.indexOf("*/", start + 2);
    return end === -1 ? undefined : end + 2;
  }
  let depth = 0;
  for (let at = start; at < text.length; at += 1) {
    const pair = text.slice(at, at + 2);
    if (pair !== "/*" && pair !== "*/") continue;
    depth += pair === "/*" ? 1 : -1;
    at += 1;
    if (depth === 0) return at + 1;
  }
  return undefined;
}

function isFirstOnLine(text: string, at: number): boolean {
  let before = at - 1;
  while (text[before] === " " || text[before] === "\t") before -= 1;
  return before < 0 || text[before] === "\n";
}

/** Directives take their whole line. Anything else after a `#`, such as Swift's `#selector(`, is code. */
const DIRECTIVES = new Set(
  (
    "if ifdef ifndef elif elifdef elifndef elseif else endif define undef include import pragma error warning line " +
    "region endregion nullable"
  ).split(" "),
);
const OTHER_BRANCH = /^el/u;

const directiveAt = (text: string, at: number): string =>
  /^#[ \t]*(\w*)/u.exec(text.slice(at, at + 40))?.[1] ?? "";

/** Skips a directive, and for `#else` and `#elif` also the other branch: it opens and closes the same brackets again. */
function endOfDirective(text: string, start: number): number {
  let depth = OTHER_BRANCH.test(directiveAt(text, start)) ? 1 : 0;
  let at = start;
  for (;;) {
    let end = endOfLine(text, at);
    while (/\\\r?$/u.test(text.slice(at, end)) && end < text.length) end = endOfLine(text, end + 1);
    if (depth === 0 || end >= text.length) return end;
    at = end + 1;
    const indent = /^[ \t]*/u.exec(text.slice(at, endOfLine(text, at)))?.[0].length ?? 0;
    if (text[at + indent] !== "#") continue;
    at += indent;
    if (directiveAt(text, at).startsWith("if")) depth += 1;
    else if (directiveAt(text, at) === "endif") depth -= 1;
  }
}

/** The end of the string or character at `at`, "open" when it has none, or undefined when none starts here. */
function endOfString(text: string, at: number, rules: Braces): number | "open" | undefined {
  const char = text[at] ?? "";
  const isAfterWord = at > 0 && WORD.test(text[at - 1] ?? "");
  if (rules.rawStrings !== undefined && (!isAfterWord || text[at - 1] === "b")) {
    const raw = rawStringAt(text, at, rules.rawStrings);
    if (raw !== undefined)
      return endOfRaw(text, raw.from, raw.end, rules.rawStrings === "C#") ?? "open";
  }
  if (rules.raw?.includes(char)) return endOfRaw(text, at + 1, char) ?? "open";
  if (char === "'" && rules.hasCharacters) {
    if (isAfterWord && !CHARACTER_PREFIX.test(text.slice(Math.max(0, at - 3), at))) return at + 1;
    CHARACTER.lastIndex = at;
    return at + (CHARACTER.exec(text)?.[0].length ?? 1);
  }
  const multiline = rules.multiline?.find((quote) => text.startsWith(quote, at));
  if (multiline !== undefined)
    return endOfQuoted(text, at + multiline.length, multiline, { isMultiline: true }) ?? "open";
  if (!rules.quotes.includes(char)) return undefined;
  // "don't" between tags, and the end of a word, open no string.
  if (rules.hasMarkup && char === "'" && isAfterWord) return at + 1;
  return endOfQuoted(text, at + 1, char, {}) ?? (rules.hasMarkup ? at + 1 : "open");
}

/** The end of a string whose text starts at `at`: past `quote`, skipping escaped characters. */
function endOfQuoted(
  text: string,
  at: number,
  quote: string,
  { isMultiline }: { readonly isMultiline?: true },
): number | undefined {
  for (let next = at; next < text.length; next += 1) {
    const char = text[next];
    if (char === "\\") next += text.startsWith("\r\n", next + 1) ? 2 : 1;
    else if (text.startsWith(quote, next)) return next + quote.length;
    else if (char === "\n" && isMultiline !== true) return undefined;
  }
  return undefined;
}

const CPP_RAW = /^R"([^()\\\s]{0,16})\(/u;
const CSHARP_RAW = /^@\$?"/u;
const RUST_RAW = /^r(#{0,16})"/u;
const RAW_START_CHARS = 20;

/** Where the text of the raw string at `at` starts, and what ends it. */
function rawStringAt(
  text: string,
  at: number,
  kind: "C++" | "C#" | "Rust",
): { readonly from: number; readonly end: string } | undefined {
  const char = text[at];
  if (char !== "R" && char !== "@" && char !== "r") return undefined;
  const start = text.slice(at, at + RAW_START_CHARS);
  if (kind === "C#") {
    const found = CSHARP_RAW.exec(start);
    return found === null ? undefined : { from: at + found[0].length, end: '"' };
  }
  const found = kind === "C++" ? CPP_RAW.exec(start) : RUST_RAW.exec(start);
  if (found === null) return undefined;
  const delimiter = found[1] ?? "";
  return { from: at + found[0].length, end: kind === "C++" ? `)${delimiter}"` : `"${delimiter}` };
}

/** Past `end`. Where `isDoubled`, the end written twice belongs to the string. */
function endOfRaw(text: string, at: number, end: string, isDoubled = false): number | undefined {
  let found = text.indexOf(end, at);
  while (isDoubled && found !== -1 && text.startsWith(end, found + end.length))
    found = text.indexOf(end, found + 2 * end.length);
  return found === -1 ? undefined : found + end.length;
}

/** Past the "`" that ends a template string, or past the "${" that interrupts it. */
function endOfTemplatePart(text: string, at: number): number | undefined {
  for (let next = at; next < text.length; next += 1) {
    if (text[next] === "\\") next += 1;
    else if (text[next] === "`") return next + 1;
    else if (text.startsWith(TEMPLATE, next)) return next + TEMPLATE.length;
  }
  return undefined;
}

function endOfRegex(text: string, at: number): number | undefined {
  let isInClass = false;
  for (let next = at + 1; next < text.length && text[next] !== "\n"; next += 1) {
    const char = text[next];
    if (char === "\\") next += 1;
    else if (char === "[") isInClass = true;
    else if (char === "]") isInClass = false;
    else if (char === "/" && !isInClass) return next + 1;
  }
  return undefined;
}

// ── Which check a file gets ─────────────────────────────────────────────────────────────────────────────────────────

/** JSON files whose readers accept comments. */
const COMMENTED_JSON =
  /(?:^|[\\/])(?:(?:ts|js)config[^\\/]*\.json|\.(?:vscode|devcontainer)[\\/][^\\/]*\.json|\.?devcontainer\.json)$/iu;

function checkFor(path: string): Check | undefined {
  const extension = /\.([A-Za-z]+)$/u.exec(path)?.[1]?.toLowerCase() ?? "";
  if (extension === "json") return COMMENTED_JSON.test(path) ? undefined : json;
  if (extension === "py" || extension === "pyi") return python;
  const rules = BRACES.get(extension);
  return rules === undefined ? undefined : braces(rules);
}

/** What an edit's result says about damage it did, or nothing. A host with a checker of its own does not need it. */
export function syntaxWarningField(path: string, before: string, after: string): JsonObject {
  const problem = introducedSyntaxProblem(path, before, after);
  return problem === undefined ? {} : { syntaxWarning: { ...problem, hint: WARNING_HINT } };
}

const WARNING_HINT =
  "The edit was written, and the file did not have this problem before it. Read the lines around it and correct them " +
  "with another edit, unless a further edit of yours completes the change.";

/** The same for the files of one patch, each by its path. */
export function syntaxWarningsField(
  files: Iterable<{ readonly path: string; readonly before: string; readonly after: string }>,
): JsonObject {
  const syntaxWarnings: JsonObject[] = [];
  for (const { path, before, after } of files) {
    const problem = introducedSyntaxProblem(path, before, after);
    if (problem !== undefined) syntaxWarnings.push({ path, ...problem });
  }
  return syntaxWarnings.length === 0 ? {} : { syntaxWarnings, hint: WARNING_HINT };
}
