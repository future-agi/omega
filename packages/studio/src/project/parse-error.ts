// Why a project file could not be parsed, without any of the file's text. A parser's own message can quote the file
// (V8's JSON.parse appends `, "<excerpt>" is not valid JSON`, and its "Unexpected token 'x'" names the offending
// character), and the files a deploy reads hold env values, tokens and private config. So the reason shown is built
// only from the parser's kind of error, matched against a fixed list, and the 1-based line and column where it stopped:
// "<parser> <reason> at line N column M", or "<parser> <reason>" when the parser names no position. Nothing the
// parser quotes is ever passed through, and a message that is not on the list becomes a fixed "syntax error".

/** The parsers a reason can name. */
export type ParseFormat = "JSON" | "YAML" | "TOML" | "dotenv" | "INI";

/** Where a parser stopped: 1-based line, and 1-based column when the parser names one. */
export interface ParseErrorSpot { readonly line: number; readonly column?: number }

/** The reason shown for a parser message that is not on a fixed list. */
export const PARSE_SYNTAX_ERROR = "syntax error";

/**
 * "<parser> <reason> at line N column M" (or "... at line N", or "<parser> <reason>"). `reason` must be a fixed phrase
 * the caller chose, never text from the file; the spot is shown only when its numbers are positive safe integers.
 */
export function formatParseReason(format: ParseFormat, reason: string, spot?: ParseErrorSpot): string {
  const at = spot === undefined || !isCount(spot.line) ? ""
    : spot.column !== undefined && isCount(spot.column) ? ` at line ${spot.line} column ${spot.column}` : ` at line ${spot.line}`;
  return `${format} ${reason}${at}`;
}

/**
 * JSON.parse's own reasons that never quote the parsed text (V8's messages up to " in JSON at position" or
 * " at position"). Only a reason on this list is shown as it is.
 */
const JSON_REASONS: ReadonlySet<string> = new Set([
  "Unexpected end of JSON input",
  "Expected property name or '}'",
  "Expected ',' or '}' after property value",
  "Expected ',' or ']' after array element",
  "Expected ':' after property name",
  "Expected double-quoted property name",
  "Unterminated string",
  "Bad control character in string literal",
  "Bad escaped character",
  "Bad Unicode escape",
  "No number after minus sign",
  "Exponent part is missing a number",
  "Unterminated fractional number",
  "Unexpected non-whitespace character after JSON"
]);

/** What any "Unexpected token …" message is shown as: that message names (and may quote) the file's text. */
const UNEXPECTED_CHARACTER = "Unexpected character";

/**
 * A whole V8 JSON.parse message that carries a position: "<reason>[ in JSON] at position N[ (line L column C)]". The
 * numbers are read only when the WHOLE message has this shape, so no digit is ever taken from a quoted excerpt.
 */
const POSITIONED = /^(.*?)(?: in JSON)? at position ([0-9]{1,9})(?: \(line ([0-9]{1,9}) column ([0-9]{1,9})\))?$/s;

/**
 * Why JSON.parse refused `text`, as "JSON <reason> at line N column M" or "JSON <reason>": the reason is the parser's
 * own when it is on JSON_REASONS, "Unexpected character" for any "Unexpected token …", else "syntax error". The line
 * and column come from V8's "(line L column C)", or from its "at position N" counted in `text` when given.
 */
export function jsonParseReason(error: unknown, text?: string): string {
  const message = error instanceof Error ? error.message : "";
  const positioned = POSITIONED.exec(message);
  const head = positioned === null ? message : positioned[1]!;
  const reason = JSON_REASONS.has(head) ? head : head.startsWith("Unexpected token") ? UNEXPECTED_CHARACTER : PARSE_SYNTAX_ERROR;
  return formatParseReason("JSON", reason, positioned === null ? undefined : jsonSpot(positioned, text));
}

function jsonSpot(positioned: RegExpExecArray, text: string | undefined): ParseErrorSpot | undefined {
  if (positioned[3] !== undefined && positioned[4] !== undefined) return { line: Number(positioned[3]), column: Number(positioned[4]) };
  const position = Number(positioned[2]);
  if (text === undefined || !Number.isSafeInteger(position) || position > text.length) return undefined;
  let line = 1, start = 0;
  for (let index = 0; index < position; index++) if (text.charCodeAt(index) === 10) { line++; start = index + 1; }
  return { line, column: position - start + 1 };
}

function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

// Which keys and names read from a project file a validation message may show. A key that is not a variable-like name,
// or a name that looks like a credential (a pasted `NAME=sk-...` line used as a key, a token used as an id), is file
// content: the message says what it is and its length, never its text. studio-protocol and core keep identical copies
// (they cannot import this package) with the same tests.

/** The shape a key or name must have to be shown: a letter or `_`, then letters, digits, `_`, `.` or `-` (at most 64). */
const SHOWN_NAME_SHAPE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
/** Credential prefixes, at the start or after a character that is not a letter or digit. */
const CREDENTIAL_PREFIX = /(?:^|[^A-Za-z0-9])(?:sk-|gh[oprsu]_|github_pat_|glpat-|xox[a-z]-|AKIA[0-9A-Z]|AIza|eyJ)/;
/** A run of token characters long enough to be a generated secret. */
const LONG_TOKEN_RUN = /[A-Za-z0-9_-]{32,}/g;

/**
 * Whether `text` looks like a credential: it has a known token prefix (sk-, ghp_ and the other GitHub prefixes,
 * github_pat_, glpat-, xox?-, AKIA, AIza, eyJ), or a run of 32 or more of [A-Za-z0-9_-] that mixes at least two of
 * lowercase letters, capitals and digits.
 */
export function looksLikeCredential(text: string): boolean {
  if (CREDENTIAL_PREFIX.test(text)) return true;
  for (const run of text.match(LONG_TOKEN_RUN) ?? []) {
    const classes = Number(/[a-z]/.test(run)) + Number(/[A-Z]/.test(run)) + Number(/[0-9]/.test(run));
    if (classes >= 2) return true;
  }
  return false;
}

/** Whether a key or name read from a file may be shown: it has the safe name shape and does not look like a credential. */
export function isShownName(text: string): boolean {
  return SHOWN_NAME_SHAPE.test(text) && !looksLikeCredential(text);
}

/** `text` when it may be shown (isShownName), else "<what> (N chars)": the default says "an unknown key (N chars)". */
export function shownName(text: string, what = "an unknown key"): string {
  return isShownName(text) ? text : `${what} (${text.length} chars)`;
}
