import { createHash } from "node:crypto";

// Test support for benchmark-name-lint.test.ts (excluded from the build, not exported from the package). The sidecars hold only sha256 digests of
// normalised names (NFKC, lowercase, trimmed, inner whitespace collapsed), so no name appears in the repository in clear text.

const WORD = /[^\W_]+(?:['’][^\W_]+)?/gu;
const SUMS_LINE = /^([0-9a-f]{64}) {2}(\S.*)$/u;

const SIDECAR_NAMES = ["benchmark-name-denylist.sums", "benchmark-name-allowlist.sums"];
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/u;

/**
 * Whether a repository path (relative to the repo root) is linted: test files, test helpers that are not named
 * *.test.ts, and every file under a testdata/, data/, test-fixtures/ or fixtures/ folder of packages/memory.
 */
export function inLintScope(file: string): boolean {
  if (!file.startsWith("packages/memory/")) return false;
  const rel = file.slice("packages/memory/".length);
  if (SIDECAR_NAMES.some((name) => rel === `test-fixtures/${name}`)) return false;
  if (/(?:^|\/)(?:testdata|data|test-fixtures|fixtures)\//u.test(rel)) return true;
  if (/^src\/testing\//u.test(rel)) return true;
  return /(?:\.test\.ts|\.test-support\.ts|-fake\.ts)$/u.test(rel) || /(?:^|\/)paired-test\.ts$/u.test(rel);
}

/**
 * How a file's bytes are read: TypeScript/JavaScript source, JSON (values and keys), JSON lines (.jsonl and .ndjson; each
 * line as JSON, or as text when it does not parse), or plain text (.yaml, .yml, .md, .txt, .csv and any other extension).
 * Limit: escapes that only YAML decodes (\x41, \U00000041, \e) are not decoded in text.
 */
export type ContentKind = "source" | "json" | "jsonl" | "text";

/** The content kind implied by a path's extension. */
export function contentKindOf(file: string): ContentKind {
  if (file.endsWith(".json")) return "json";
  if (file.endsWith(".jsonl") || file.endsWith(".ndjson")) return "jsonl";
  return SOURCE_EXTENSION.test(file) ? "source" : "text";
}

/** Every string value and object key of a JSON document, or undefined when the text is not valid JSON. */
export function jsonStrings(text: string): string[] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  const out: string[] = [];
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) for (const item of value) stack.push(item);
    else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value)) { out.push(key); stack.push(item); }
  }
  return out;
}

const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/gu;
const JSON_SIMPLE_ESCAPES: Readonly<Record<string, string>> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/** text with its JSON escapes (\n \t \r \b \f \" \/ \\ \uXXXX) decoded once; other backslashes are kept. */
export function decodeJsonEscapes(text: string): string {
  return text.replace(JSON_ESCAPE, (_match, hex: string | undefined, simple: string) =>
    hex !== undefined ? String.fromCharCode(Number.parseInt(hex, 16)) : JSON_SIMPLE_ESCAPES[simple] ?? simple);
}

/** One text unit read as given and, when it holds a JSON escape, as a second copy with those escapes decoded. */
function withJsonCopy(text: string): string[] {
  if (!text.includes("\\")) return [text];
  const decoded = decodeJsonEscapes(text);
  return decoded === text ? [text] : [text, decoded];
}

/** text as given with up to two JSON-decoded copies (a decode of the decode, for double-escaped JSON), stopping when unchanged. */
function withTwoJsonCopies(text: string): string[] {
  const copies = withJsonCopy(text);
  const once = copies.at(-1) as string;
  return copies.length === 1 ? copies : [...copies, ...withJsonCopy(once).slice(1)];
}

/** The text units of a JSON-lines document: each line's strings and keys, or the line as text when it is not JSON. */
function jsonLinesUnits(content: string): string[][] {
  const units: string[][] = [];
  for (const line of content.split("\n")) {
    if (line.trim().length === 0) continue;
    const strings = jsonStrings(line);
    if (strings === undefined) units.push(withJsonCopy(line));
    else for (const value of strings) units.push(withJsonCopy(value));
  }
  return units;
}

/** sha256 of text as lowercase hex. */
export function sha256Hex(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

/** Decode the escape that starts at source[index] (a backslash): its text and the index after it. */
function decodeEscape(source: string, index: number): { text: string; next: number } {
  const code = source[index + 1] as string;
  const hex = (digits: number): { text: string; next: number } | undefined => {
    const body = source.slice(index + 2, index + 2 + digits);
    return body.length === digits && /^[0-9a-fA-F]+$/u.test(body) ? { text: String.fromCodePoint(Number.parseInt(body, 16)), next: index + 2 + digits } : undefined;
  };
  if (code === "x") return hex(2) ?? { text: "x", next: index + 2 };
  if (code === "u") {
    if (source[index + 2] === "{") {
      // Leading zeros are allowed in any number; past them at most six hex digits fit, so the look-ahead stays bounded.
      let digits = index + 3;
      while (source[digits] === "0") digits += 1;
      const offset = source.slice(digits, digits + 7).indexOf("}");
      const close = offset < 0 ? -1 : digits + offset;
      const body = close < 0 ? "" : (close === digits && digits > index + 3 ? "0" : source.slice(digits, close));
      if (/^[0-9a-fA-F]{1,6}$/u.test(body) && Number.parseInt(body, 16) <= 0x10ffff) return { text: String.fromCodePoint(Number.parseInt(body, 16)), next: close + 1 };
      return { text: "u", next: index + 2 };
    }
    return hex(4) ?? { text: "u", next: index + 2 };
  }
  if (code === "\n") return { text: "", next: index + 2 };
  return { text: SIMPLE_ESCAPES[code] ?? code, next: index + 2 };
}

const IDENTIFIER_CHAR = /[\p{L}\p{N}_$]/u;

/** The decoded \uXXXX or \u{...} escape at source[index], or undefined when none starts there. */
function unicodeEscapeAt(source: string, index: number): { text: string; next: number } | undefined {
  if (source[index] !== "\\" || source[index + 1] !== "u") return undefined;
  const escape = decodeEscape(source, index);
  return escape.next > index + 2 ? escape : undefined;
}
const REGEX_PRECEDING_KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await", "instanceof"]);
// Keywords that end no operand but leave regexAllowed false; a template after one is not tagged.
const NON_TAG_KEYWORDS = new Set(["default", "extends", "satisfies", "as"]);
const CAMEL_BOUNDARY = /(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;

/** Words of one identifier: split at camelCase boundaries, underscores and dollar signs. */
function identifierWords(identifier: string): string[] {
  return identifier.split(/[_$]+/u).flatMap((part) => part.split(CAMEL_BOUNDARY)).filter((word) => word.length > 0);
}

/** Text units of TypeScript or JavaScript source: decoded string literals, comment text, identifier word runs, and regex bodies. */
export interface SourceUnits {
  readonly literals: string[];
  readonly comments: string[];
  readonly identifiers: string[][];
  readonly regexes: string[];
}

/** The lowercased letter when every member of a character class body is a case variant of one letter ("Mm"), else undefined. */
function caseClassLetter(members: string): string | undefined {
  if (!/^\p{L}+$/u.test(members)) return undefined;
  const letters = new Set(Array.from(members, (letter) => letter.toLowerCase()));
  return letters.size === 1 ? [...letters][0] : undefined;
}

/**
 * The readable text of one regex literal body. A \u or \x escape is decoded to its character, and a class of case variants
 * of one letter ([Mm]) reads as that letter; every other escape (\s, \b, \.), every other character class, and each {n,m}
 * quantifier becomes a space, so `/Ana\swent/u` reads as "Ana went". Limit: a name split by alternation (/Mira(?:bel)/) is not read.
 */
export function regexBodyText(body: string): string {
  let text = "";
  let index = 0;
  while (index < body.length) {
    const char = body[index] as string;
    if (char === "\\" && index + 1 < body.length) {
      const code = body[index + 1];
      if (code === "u" || code === "x") {
        const escape = decodeEscape(body, index);
        if (escape.next > index + 2) { text += escape.text; index = escape.next; continue; }
      }
      text += " ";
      index += 2;
    } else if (char === "[") {
      const start = index + 1;
      index = start;
      while (index < body.length && body[index] !== "]") index += body[index] === "\\" ? 2 : 1;
      text += caseClassLetter(body.slice(start, index)) ?? " ";
      index += 1;
    } else if (char === "{") {
      // A quantifier is short ({2}, {1,30}); the bounded look-ahead keeps the scan linear.
      const quantifier = /^\{\d*(?:,\d*)?\}/u.exec(body.slice(index, index + 24));
      text += " ";
      index += quantifier === null ? 1 : quantifier[0].length;
    } else {
      text += char;
      index += 1;
    }
  }
  return text;
}

/**
 * Split source into string literals (escapes decoded; a template's text around its ${...} expressions forms one literal,
 * and the expressions are read as code, nested templates included), comments, and runs of identifier words (consecutive identifiers
 * separated only by whitespace form one run). A regex literal body is read as one unit (see regexBodyText), and a `//`
 * inside it is not a comment.
 */
export function sourceUnits(source: string): SourceUnits {
  const literals: string[] = [];
  const comments: string[] = [];
  const identifiers: string[][] = [];
  const regexes: string[] = [];
  let run: string[] = [];
  const flush = (): void => { if (run.length > 0) identifiers.push(run); run = []; };
  // The last significant token decides whether a slash starts a regex (after an operator or keyword) or divides.
  let regexAllowed = true;
  let failedRegexLineEnd = 0;
  let lastIdentifier = "";
  let index = 0;
  // Open template literals and the ${...} expressions inside them, innermost last. A template frame collects its text;
  // a code frame counts the braces opened inside its expression, so the matching } returns to the template.
  // A tagged template (String.raw`...`, tag`...`) keeps its text raw: its backslashes stay and separate words.
  const frames: Array<{ kind: "template"; text: string; raw: boolean } | { kind: "code"; depth: number }> = [];
  while (index < source.length) {
    const char = source[index] as string;
    const next = source[index + 1];
    const frame = frames.at(-1);
    if (frame?.kind === "template") {
      if (char === "`") {
        literals.push(frame.text);
        frames.pop();
        index += 1;
        regexAllowed = false;
      } else if (char === "$" && next === "{") {
        frame.text += " ";
        frames.push({ kind: "code", depth: 0 });
        index += 2;
        regexAllowed = true;
      } else if (char === "\\" && index + 1 < source.length && frame.raw) {
        frame.text += source.slice(index, index + 2);
        index += 2;
      } else if (char === "\\" && index + 1 < source.length) {
        const escape = decodeEscape(source, index);
        frame.text += escape.text;
        index = escape.next;
      } else {
        frame.text += char;
        index += 1;
      }
    } else if (char === "`") {
      flush();
      // A tagged template follows a tag identifier (whitespace aside) or a `)` or `]` directly before the backtick, so an
      // untagged template after a control-flow header such as `if (ok) ` or after `export default` stays decoded.
      let before = index - 1;
      while (before >= 0 && /\s/u.test(source[before] as string)) before -= 1;
      const previous = before >= 0 ? source[before] as string : " ";
      const tagged = (IDENTIFIER_CHAR.test(previous) && !NON_TAG_KEYWORDS.has(lastIdentifier)) || (before === index - 1 && ")]".includes(previous));
      frames.push({ kind: "template", text: "", raw: !regexAllowed && tagged });
      index += 1;
    } else if (frame?.kind === "code" && (char === "{" || char === "}")) {
      flush();
      if (char === "{") frame.depth += 1;
      else if (frame.depth > 0) frame.depth -= 1;
      else frames.pop();
      index += 1;
      regexAllowed = char === "{";
    } else if (char === "/" && next === "/") {
      flush();
      const start = index + 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      comments.push(source.slice(start, index));
    } else if (char === "/" && next === "*") {
      flush();
      const end = source.indexOf("*/", index + 2);
      comments.push(source.slice(index + 2, end < 0 ? source.length : end));
      index = end < 0 ? source.length : end + 2;
    } else if (char === "'" || char === '"') {
      flush();
      let text = "";
      index += 1;
      while (index < source.length && source[index] !== char) {
        if (source[index] === "\\" && index + 1 < source.length) {
          const escape = decodeEscape(source, index);
          text += escape.text;
          index = escape.next;
          continue;
        }
        if (source[index] === "\n") break;
        text += source[index];
        index += 1;
      }
      literals.push(text);
      index += 1;
      regexAllowed = false;
    } else if (char === "/" && regexAllowed && index >= failedRegexLineEnd) {
      flush();
      let cursor = index + 1;
      let inClass = false;
      while (cursor < source.length && source[cursor] !== "\n" && (inClass || source[cursor] !== "/")) {
        if (source[cursor] === "\\") cursor += 1;
        else if (source[cursor] === "[") inClass = true;
        else if (source[cursor] === "]") inClass = false;
        cursor += 1;
      }
      if (source[cursor] === "/") {
        regexes.push(regexBodyText(source.slice(index + 1, cursor)));
        cursor += 1;
        while (cursor < source.length && IDENTIFIER_CHAR.test(source[cursor] as string)) cursor += 1;
        index = cursor;
        regexAllowed = false;
      } else {
        // No regex closes on the rest of this line; later slashes on it divide, so no slash rescans the line.
        failedRegexLineEnd = cursor;
        index += 1;
        regexAllowed = true;
      }
    } else if (IDENTIFIER_CHAR.test(char) || unicodeEscapeAt(source, index) !== undefined) {
      // An identifier or unquoted key; \uXXXX and \u{...} escapes inside it are decoded before it is split into words.
      let identifier = "";
      let end = index;
      while (end < source.length) {
        if (IDENTIFIER_CHAR.test(source[end] as string)) {
          identifier += source[end];
          end += 1;
          continue;
        }
        const escape = unicodeEscapeAt(source, end);
        if (escape === undefined) break;
        identifier += escape.text;
        end = escape.next;
      }
      run.push(...identifierWords(identifier));
      regexAllowed = REGEX_PRECEDING_KEYWORDS.has(identifier);
      lastIdentifier = identifier;
      index = end;
    } else {
      if (!/\s/u.test(char)) {
        flush();
        // A postfix non-null `!` or `++`/`--` directly after an identifier, `)` or `]` ends an operand: a slash after it divides.
        const previous = index > 0 ? source[index - 1] as string : " ";
        const afterOperand = !regexAllowed && (IDENTIFIER_CHAR.test(previous) || ")]".includes(previous));
        if (afterOperand && (char === "!" || ((char === "+" || char === "-") && next === char))) {
          if (char !== "!") index += 1;
        } else {
          regexAllowed = !")]}".includes(char);
        }
      }
      index += 1;
    }
  }
  flush();
  // An unterminated template keeps its text.
  for (const open of frames) if (open.kind === "template") literals.push(open.text);
  return { literals, comments, identifiers, regexes };
}

/** The decoded text (escapes resolved) of every string literal ('...', "...", `...`, template text included) in source. */
export function stringLiterals(source: string): string[] {
  return sourceUnits(source).literals;
}

/** Digests of every 1-, 2- and 3-word window of a word sequence. */
function sequenceDigests(words: readonly string[]): string[] {
  const digests: string[] = [];
  for (let start = 0; start < words.length; start += 1) {
    for (let size = 1; size <= 3 && start + size <= words.length; size += 1) digests.push(sha256Hex(words.slice(start, start + size).join(" ")));
  }
  return digests;
}

/**
 * Digests of every 1-, 2- and 3-word window of one text unit. Apostrophe-joined tokens ("name's") are read twice: joined,
 * and split at the apostrophe so the bare name forms a window of its own.
 */
function windowDigests(literal: string): string[] {
  const joined = literal.normalize("NFKC").toLowerCase().match(WORD) ?? [];
  const digests = sequenceDigests(joined);
  if (joined.some((word) => /['’]/u.test(word))) digests.push(...sequenceDigests(joined.flatMap((word) => word.split(/['’]/u))));
  return digests;
}

/**
 * Every text unit of source: string literals and comments (each with a JSON-decoded copy, for escaped JSON held in a
 * string or quoted in a comment), identifier word runs, and regex bodies.
 */
function sourceTextUnits(source: string): string[][] {
  const units = sourceUnits(source);
  return [...units.literals.map(withJsonCopy), ...units.comments.map(withJsonCopy),
    ...units.identifiers.map((words) => [words.join(" ")]), ...units.regexes.map((text) => [text])];
}

/**
 * The window digests of one text unit read in one or more copies. A digest counts as often as in the copy that holds it
 * most, so a name that both copies carry is counted once.
 */
function unitDigests(copies: readonly string[]): string[] {
  if (copies.length === 1) return windowDigests(copies[0] as string);
  const most = new Map<string, number>();
  for (const copy of copies) {
    const counts = new Map<string, number>();
    for (const digest of windowDigests(copy)) counts.set(digest, (counts.get(digest) ?? 0) + 1);
    for (const [digest, count] of counts) if (count > (most.get(digest) ?? 0)) most.set(digest, count);
  }
  const digests: string[] = [];
  for (const [digest, count] of most) for (let i = 0; i < count; i += 1) digests.push(digest);
  return digests;
}

/** The text units of content by kind; each unit lists the copies of its text that are read. */
function contentUnits(content: string, kind: ContentKind): string[][] {
  if (kind === "text") return [withTwoJsonCopies(content)];
  if (kind === "jsonl") return jsonLinesUnits(content);
  if (kind === "json") {
    const strings = jsonStrings(content);
    if (strings !== undefined) return strings.map(withJsonCopy);
  }
  return sourceTextUnits(content);
}

/**
 * Counts of denylisted window matches in the text of content: literals, comments, identifiers and regex bodies for source,
 * values and keys for JSON and JSON lines, and the whole text for other files, with JSON escapes decoded in a second copy
 * (and once more in a third copy for text files).
 */
export function scanContent(content: string, hard: ReadonlySet<string>, soft: ReadonlySet<string>,
  kind: ContentKind = "source"): { hard: number; soft: number } {
  let hardCount = 0;
  let softCount = 0;
  for (const unit of contentUnits(content, kind)) {
    for (const digest of unitDigests(unit)) {
      if (hard.has(digest)) hardCount += 1;
      else if (soft.has(digest)) softCount += 1;
    }
  }
  return { hard: hardCount, soft: softCount };
}

/**
 * The lint verdict for one file: a failure message (path and count only) or none, and the soft count. A file on the
 * allowlist at its recorded sha256 is exempt; an allowlisted file with other bytes is linted like a new file.
 */
export function checkFile(path: string, bytes: string, hard: ReadonlySet<string>, soft: ReadonlySet<string>,
  allowlist: ReadonlyMap<string, string>): { failure?: string; soft: number } {
  const listed = allowlist.get(path);
  const counts = scanContent(bytes, hard, soft, contentKindOf(path));
  if (listed !== undefined && listed === sha256Hex(bytes)) return { soft: counts.soft };
  if (counts.hard === 0) return { soft: counts.soft };
  const reason = listed === undefined ? "is not on the allowlist" : "left the allowlist (its bytes changed); it must be clean or its line re-recorded with a reviewer";
  return { failure: `${path}: ${counts.hard} denylisted name occurrence(s); the file ${reason}`, soft: counts.soft };
}

/** Parse a sidecar strictly: 64 lowercase hex, two spaces, a label; no duplicate digest or label. Throws a named error. */
export function parseSums(text: string, name: string, labelPattern: RegExp): Map<string, string> {
  const entries = new Map<string, string>();
  const digests = new Set<string>();
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  lines.forEach((line, i) => {
    const match = SUMS_LINE.exec(line);
    if (match === null || !labelPattern.test(match[2] as string)) throw new Error(`${name}: line ${i + 1} is malformed`);
    const [, digest, label] = match as unknown as [string, string, string];
    if (digests.has(digest) || entries.has(label)) throw new Error(`${name}: line ${i + 1} duplicates an earlier entry`);
    digests.add(digest);
    entries.set(label, digest);
  });
  return entries;
}
