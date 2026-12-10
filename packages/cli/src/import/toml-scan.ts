/**
 * LOCAL-AGENT IMPORT — the low-level, pure scanners behind the TOML-subset reader (`toml-lite.ts`).
 *
 * One concern: given a string + an index, read ONE thing — a value (string/number/bool/array/inline
 * table), a bare scalar token, or the segments of a dotted key — plus the small table-mutation helpers
 * those need. No filesystem, no document-level control flow (that lives in `toml-lite.ts`). Split out
 * so each file stays a single, sub-400-line concern per the repo's module-size rule.
 *
 * Everything here is TOLERANT: on malformed input it returns the best partial result and never throws.
 */

/** A parsed TOML value. Tables/arrays nest; scalars are JS primitives. */
export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;

/** A parsed TOML table (a plain nested object). */
export interface TomlTable {
  [key: string]: TomlValue;
}

export interface ReadResult {
  readonly value: TomlValue;
  readonly next: number;
}

export function isTable(value: TomlValue | undefined): value is TomlTable {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function skipSpaces(s: string, i: number): number {
  while (i < s.length && (s[i] === " " || s[i] === "\t")) {
    i += 1;
  }
  return i;
}

export function skipToLineEnd(s: string, i: number): number {
  while (i < s.length && s[i] !== "\n") {
    i += 1;
  }
  return i + 1; // step past the newline
}

// --- key handling ------------------------------------------------------------------------------

/** Split a dotted key into segments, honoring quoted segments that may contain `.`. */
export function splitDottedKey(raw: string): string[] {
  const segments: string[] = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    i = skipSpaces(raw, i);
    if (i >= n) {
      break;
    }
    const c = raw[i];
    if (c === '"' || c === "'") {
      const str = readString(raw, i, c === '"');
      segments.push(str.value);
      i = skipSpaces(raw, str.next);
    } else {
      let j = i;
      while (j < n && raw[j] !== "." && raw[j] !== " " && raw[j] !== "\t") {
        j += 1;
      }
      const seg = raw.slice(i, j).trim();
      if (seg.length > 0) {
        segments.push(seg);
      }
      i = skipSpaces(raw, j);
    }
    if (i < n && raw[i] === ".") {
      i += 1;
    }
  }
  return segments;
}

/** Ensure the nested table at `keys` exists (creating intermediates) and return it. */
export function ensureTable(root: TomlTable, keys: readonly string[]): TomlTable {
  let node: TomlTable = root;
  for (const key of keys) {
    const existing = node[key];
    if (isTable(existing)) {
      node = existing;
    } else if (Array.isArray(existing) && existing.length > 0 && isTable(existing[existing.length - 1])) {
      // Descend into the most recent element of an array-of-tables (TOML dotted addressing).
      node = existing[existing.length - 1] as TomlTable;
    } else {
      const fresh: TomlTable = {};
      node[key] = fresh;
      node = fresh;
    }
  }
  return node;
}

/** Append a new table to the array-of-tables at `keys` and return the new element. */
export function appendArrayTable(root: TomlTable, keys: readonly string[]): TomlTable {
  if (keys.length === 0) {
    return root;
  }
  const parentKeys = keys.slice(0, -1);
  const last = keys[keys.length - 1] as string;
  const parent = ensureTable(root, parentKeys);
  const existing = parent[last];
  const arr: TomlValue[] = Array.isArray(existing) ? existing : [];
  if (!Array.isArray(existing)) {
    parent[last] = arr;
  }
  const fresh: TomlTable = {};
  arr.push(fresh);
  return fresh;
}

/** Assign `value` into `table` at the dotted `keys`, creating intermediate tables. */
export function assignInto(table: TomlTable, keys: readonly string[], value: TomlValue): void {
  const parent = ensureTable(table, keys.slice(0, -1));
  const last = keys[keys.length - 1] as string;
  parent[last] = value;
}

// --- value scanner -----------------------------------------------------------------------------

export function readValue(s: string, i: number): ReadResult {
  i = skipSpaces(s, i);
  const c = s[i];
  if (c === '"' || c === "'") {
    const str = readString(s, i, c === '"');
    return { value: str.value, next: str.next };
  }
  if (c === "[") {
    return readArray(s, i);
  }
  if (c === "{") {
    return readInlineTable(s, i);
  }
  return readBareToken(s, i);
}

/** Read a basic (`"`, escapes) or literal (`'`, verbatim) string starting at the opening quote. */
export function readString(s: string, i: number, basic: boolean): { readonly value: string; readonly next: number } {
  const quote = basic ? '"' : "'";
  let j = i + 1;
  let out = "";
  while (j < s.length) {
    const c = s[j];
    if (c === "\n") {
      break; // single-line strings only; tolerate an unterminated string at line end
    }
    if (basic && c === "\\") {
      const esc = readEscape(s, j + 1);
      out += esc.value;
      j = esc.next;
      continue;
    }
    if (c === quote) {
      j += 1;
      break;
    }
    out += c;
    j += 1;
  }
  return { value: out, next: j };
}

function readEscape(s: string, i: number): { readonly value: string; readonly next: number } {
  const c = s[i];
  switch (c) {
    case "n":
      return { value: "\n", next: i + 1 };
    case "t":
      return { value: "\t", next: i + 1 };
    case "r":
      return { value: "\r", next: i + 1 };
    case "b":
      return { value: "\b", next: i + 1 };
    case "f":
      return { value: "\f", next: i + 1 };
    case '"':
      return { value: '"', next: i + 1 };
    case "\\":
      return { value: "\\", next: i + 1 };
    case "u":
      return readUnicodeEscape(s, i + 1, 4);
    case "U":
      return readUnicodeEscape(s, i + 1, 8);
    default:
      // Unknown escape: keep it verbatim (tolerant) so we never lose characters.
      return { value: c ?? "", next: i + 1 };
  }
}

function readUnicodeEscape(s: string, i: number, width: number): { readonly value: string; readonly next: number } {
  const hex = s.slice(i, i + width);
  if (/^[0-9a-fA-F]+$/.test(hex)) {
    try {
      return { value: String.fromCodePoint(parseInt(hex, 16)), next: i + width };
    } catch {
      // fall through to verbatim
    }
  }
  return { value: "", next: i };
}

/** Read an array `[ … ]` (elements separated by commas; multi-line + inner comments tolerated). */
function readArray(s: string, i: number): ReadResult {
  const out: TomlValue[] = [];
  let j = i + 1; // past '['
  while (j < s.length) {
    j = skipArrayFiller(s, j);
    if (j >= s.length || s[j] === "]") {
      j += 1;
      break;
    }
    const element = readValue(s, j);
    out.push(element.value);
    j = skipArrayFiller(s, element.next);
    if (s[j] === ",") {
      j += 1;
    } else if (s[j] === "]") {
      j += 1;
      break;
    }
  }
  return { value: out, next: j };
}

/** Inside an array: skip whitespace, newlines, and `# …` line comments between elements. */
function skipArrayFiller(s: string, j: number): number {
  while (j < s.length) {
    const c = s[j];
    if (c === " " || c === "\t" || c === "\n") {
      j += 1;
    } else if (c === "#") {
      j = skipToLineEnd(s, j);
    } else {
      break;
    }
  }
  return j;
}

/** Read an inline table `{ key = value, … }`. */
function readInlineTable(s: string, i: number): ReadResult {
  const table: TomlTable = {};
  let j = i + 1; // past '{'
  while (j < s.length) {
    j = skipArrayFiller(s, j);
    if (j >= s.length || s[j] === "}") {
      j += 1;
      break;
    }
    const assignAt = findInlineEquals(s, j);
    if (assignAt < 0) {
      break;
    }
    const keys = splitDottedKey(s.slice(j, assignAt).trim());
    const read = readValue(s, assignAt + 1);
    if (keys.length > 0) {
      assignInto(table, keys, read.value);
    }
    j = skipArrayFiller(s, read.next);
    if (s[j] === ",") {
      j += 1;
    } else if (s[j] === "}") {
      j += 1;
      break;
    }
  }
  return { value: table, next: j };
}

/** Find the `=` for the next inline-table pair, at quote-depth 0, stopping at `}` or `,`. */
function findInlineEquals(s: string, i: number): number {
  let quote: string | undefined;
  for (let j = i; j < s.length; j += 1) {
    const c = s[j];
    if (quote !== undefined) {
      if (c === quote) {
        quote = undefined;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "=") {
      return j;
    }
    if (c === "}" || c === "\n") {
      return -1;
    }
  }
  return -1;
}

/** Read a bare scalar token (bool / number / fallback string), stopping at a separator or comment. */
function readBareToken(s: string, i: number): ReadResult {
  let j = i;
  while (j < s.length) {
    const c = s[j];
    if (c === "\n" || c === "," || c === "]" || c === "}" || c === "#") {
      break;
    }
    j += 1;
  }
  const token = s.slice(i, j).trim();
  return { value: coerceScalar(token), next: j };
}

/** Coerce a bare token into a boolean / number, falling back to the raw string (dates, unknowns). */
export function coerceScalar(token: string): TomlValue {
  if (token === "true") {
    return true;
  }
  if (token === "false") {
    return false;
  }
  if (token === "inf" || token === "+inf") {
    return Infinity;
  }
  if (token === "-inf") {
    return -Infinity;
  }
  if (token === "nan" || token === "+nan" || token === "-nan") {
    return NaN;
  }
  const hex = /^([+-]?)0x([0-9a-fA-F](?:[0-9a-fA-F_]*[0-9a-fA-F])?)$/.exec(token);
  if (hex) {
    return applySign(hex[1], parseInt((hex[2] ?? "").replace(/_/g, ""), 16));
  }
  const oct = /^([+-]?)0o([0-7](?:[0-7_]*[0-7])?)$/.exec(token);
  if (oct) {
    return applySign(oct[1], parseInt((oct[2] ?? "").replace(/_/g, ""), 8));
  }
  const bin = /^([+-]?)0b([01](?:[01_]*[01])?)$/.exec(token);
  if (bin) {
    return applySign(bin[1], parseInt((bin[2] ?? "").replace(/_/g, ""), 2));
  }
  // Decimal integer or float (with optional `_` separators and exponent).
  if (/^[+-]?[0-9](?:[0-9_]*[0-9])?(?:\.[0-9](?:[0-9_]*[0-9])?)?(?:[eE][+-]?[0-9](?:[0-9_]*[0-9])?)?$/.test(token)) {
    const num = Number(token.replace(/_/g, ""));
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return token;
}

function applySign(sign: string | undefined, value: number): number {
  return sign === "-" ? -value : value;
}
