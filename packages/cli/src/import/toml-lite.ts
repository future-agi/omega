/**
 * LOCAL-AGENT IMPORT — a tiny, dependency-free TOML *subset* parser (public API + document driver).
 * The low-level scanners live in `toml-scan.ts`; this file owns the statement-level control flow and
 * the small navigation helpers callers use.
 *
 * WHY this exists: Codex stores its config (model preference + `[mcp_servers.*]` blocks) in
 * `~/.codex/config.toml`. To read those importable artifacts we need to parse TOML, but the repo ships
 * ZERO toml dependency (checked `package.json`) and the mandate is "zero new npm deps". A full TOML
 * implementation is far more than we need, so this covers exactly the constructs a real Codex config
 * uses:
 *
 *   - comments (`# …`), blank lines, `\r\n`/`\r` newlines
 *   - standard tables `[a.b.c]` and array-of-tables `[[a.b]]`
 *   - dotted keys (`a.b = 1`) and quoted key segments (`"weird.key" = …`)
 *   - values: basic strings (escapes), literal strings, booleans, integers (dec/hex/oct/bin, `_`
 *     separators), floats (incl. exponents, inf/nan), arrays (incl. multi-line + arrays of strings),
 *     and inline tables (`{ KEY = "v" }`, used for `env = { … }`)
 *
 * It is deliberately TOLERANT (a best-effort reader, never a validator): malformed input yields the
 * best partial table it can rather than throwing, because this runs on a first-run onboarding path over
 * someone else's config file and must never crash the scan. It is READ-ONLY: it only parses a string a
 * caller already read; it never touches the filesystem.
 *
 * NOT supported (intentionally, and none appear in a Codex MCP/model config): multi-line basic/literal
 * strings (`"""…"""`/`'''…'''`); RFC-3339 datetimes are returned as their raw string token.
 */
import {
  appendArrayTable,
  assignInto,
  ensureTable,
  isTable,
  readValue,
  splitDottedKey,
  skipSpaces,
  skipToLineEnd,
  type TomlTable,
  type TomlValue
} from "./toml-scan.js";

export type { TomlTable, TomlValue } from "./toml-scan.js";
// Re-export the pure scalar/key helpers so the public surface stays in one import site.
export { coerceScalar, splitDottedKey } from "./toml-scan.js";

/** Parse a TOML-subset document into a nested table. Never throws — returns a partial table on error. */
export function parseTomlLite(text: string): TomlTable {
  const root: TomlTable = {};
  try {
    parseDocument(normalizeNewlines(text), root);
  } catch {
    // Tolerant by contract: a parse fault surfaces as whatever we accumulated, never an exception.
  }
  return root;
}

/** Navigate a dotted path into a parsed table, returning the nested table there (or undefined). */
export function tomlTableAt(root: TomlTable, dottedPath: string): TomlTable | undefined {
  let node: TomlTable = root;
  for (const seg of splitDottedKey(dottedPath)) {
    const next = node[seg];
    if (!isTable(next)) {
      return undefined;
    }
    node = next;
  }
  return node;
}

/** Read a top-level (or dotted) string value, when present and actually a string. */
export function tomlString(root: TomlTable, dottedPath: string): string | undefined {
  const segs = splitDottedKey(dottedPath);
  const last = segs.pop();
  if (last === undefined) {
    return undefined;
  }
  let node: TomlTable = root;
  for (const seg of segs) {
    const next = node[seg];
    if (!isTable(next)) {
      return undefined;
    }
    node = next;
  }
  const value = node[last];
  return typeof value === "string" ? value : undefined;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

// --- document driver ---------------------------------------------------------------------------

function parseDocument(s: string, root: TomlTable): void {
  let i = 0;
  const n = s.length;
  // `current` is the table into which bare `key = value` statements land (the last table header seen).
  let current: TomlTable = root;
  while (i < n) {
    i = skipBlank(s, i);
    if (i >= n) {
      break;
    }
    const c = s[i];
    if (c === "#") {
      i = skipToLineEnd(s, i);
      continue;
    }
    if (c === "[") {
      const header = readHeader(s, i);
      current = header.arrayOfTables
        ? appendArrayTable(root, header.keys)
        : ensureTable(root, header.keys);
      i = skipToLineEnd(s, header.next);
      continue;
    }
    // A key/value statement: `dotted.key = value` (optionally trailing whitespace + comment).
    const assignAt = findTopLevelEquals(s, i);
    if (assignAt < 0) {
      // No `=` on this line — unparseable; skip it rather than derail the whole file.
      i = skipToLineEnd(s, i);
      continue;
    }
    const keys = splitDottedKey(s.slice(i, assignAt).trim());
    const read = readValue(s, assignAt + 1);
    if (keys.length > 0) {
      assignInto(current, keys, read.value);
    }
    i = skipToLineEnd(s, read.next);
  }
}

/** Advance past spaces, tabs, and full newlines (blank lines). Stops at the first content char. */
function skipBlank(s: string, i: number): number {
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t" || c === "\n") {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

/** Find the first `=` at quote-depth 0 on the current line (the key/value separator). */
function findTopLevelEquals(s: string, i: number): number {
  let quote: string | undefined;
  for (let j = i; j < s.length; j += 1) {
    const c = s[j];
    if (c === "\n") {
      return -1;
    }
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
  }
  return -1;
}

interface HeaderResult {
  readonly keys: readonly string[];
  readonly arrayOfTables: boolean;
  readonly next: number;
}

/** Parse a `[table]` or `[[array.of.tables]]` header starting at the `[`. */
function readHeader(s: string, i: number): HeaderResult {
  const arrayOfTables = s[i + 1] === "[";
  const open = arrayOfTables ? i + 2 : i + 1;
  const closeToken = arrayOfTables ? "]]" : "]";
  let j = open;
  let quote: string | undefined;
  while (j < s.length && s[j] !== "\n") {
    const c = s[j];
    if (quote !== undefined) {
      if (c === quote) {
        quote = undefined;
      }
      j += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      j += 1;
      continue;
    }
    if (arrayOfTables ? c === "]" && s[j + 1] === "]" : c === "]") {
      break;
    }
    j += 1;
  }
  const inner = s.slice(open, j).trim();
  return { keys: splitDottedKey(inner), arrayOfTables, next: j + closeToken.length };
}
