/**
 * Focused, zero-dependency YAML subset parser for reading foreign MCP config files
 * (e.g. `~/.hermes/config.yaml` `mcp_servers:` and `model:`).
 *
 * Handles:
 *   - nested block mappings (`key: value`, `key:\n  child: ...`)
 *   - block sequences (`- item`, `- key: val`)
 *   - inline flow sequences (`["-y", "pkg"]`) and flow mappings (`{ a: 1, b: "x" }`)
 *   - single/double quoted strings, booleans, numbers, null, `#` comments outside quotes
 *   - literal/folded block scalars (`|`, `>`, `|-`, `>-`) so long prompt fields never break parsing
 *
 * Tolerant: malformed lines are skipped rather than throwing.
 */

export type YamlValue = string | number | boolean | null | YamlObject | readonly YamlValue[];
export interface YamlObject {
  [key: string]: YamlValue;
}

interface RawLine {
  readonly indent: number;
  readonly text: string;
}

/** Strip an inline `# comment` that is outside single/double quotes. */
function stripInlineComment(raw: string): string {
  let quote: '"' | "\x27" | undefined;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "\x27" && raw[i + 1] === "\x27") {
          i += 1;
          continue;
        }
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "\x27") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/u.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

/** Split a flow collection body by top-level commas (respecting quotes and nested `[]`/`{}`). */
function splitFlowItems(body: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: '"' | "\x27" | undefined;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\" && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "\x27" && body[i + 1] === "\x27") {
          i += 1;
          continue;
        }
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "\x27") {
      quote = ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      items.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

/** Find the index of the key/value `:` separator outside quotes and flow brackets. */
function findColonIndex(text: string): number {
  let quote: '"' | "\x27" | undefined;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "\x27" && text[i + 1] === "\x27") {
          i += 1;
          continue;
        }
        quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "\x27") {
      quote = ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === ":" && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || /\s/u.test(next)) return i;
    }
  }
  return -1;
}

function unquoteKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("\x27") && trimmed.endsWith("\x27")) {
    return trimmed.slice(1, -1).replaceAll("\x27\x27", "\x27");
  }
  return trimmed;
}

/** Parse an inline YAML scalar or flow collection (`[...]`, `{...}`). */
export function parseYamlScalar(raw: string): YamlValue {
  const text = raw.trim();
  if (text === "" || text === "~" || text === "null" || text === "Null" || text === "NULL") {
    return null;
  }
  if (text === "true" || text === "True" || text === "TRUE") return true;
  if (text === "false" || text === "False" || text === "FALSE") return false;
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "string") return parsed;
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length >= 2 && text.startsWith("\x27") && text.endsWith("\x27")) {
    return text.slice(1, -1).replaceAll("\x27\x27", "\x27");
  }
  if (text.startsWith("[") && text.endsWith("]")) {
    const inner = text.slice(1, -1).trim();
    return inner === "" ? [] : splitFlowItems(inner).map((item) => parseYamlScalar(item));
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    const inner = text.slice(1, -1).trim();
    const obj: YamlObject = {};
    if (inner === "") return obj;
    for (const part of splitFlowItems(inner)) {
      const colon = findColonIndex(part);
      if (colon <= 0) continue;
      const key = unquoteKey(part.slice(0, colon));
      if (key.length > 0) obj[key] = parseYamlScalar(part.slice(colon + 1));
    }
    return obj;
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(text)) {
    const n = Number(text);
    if (Number.isFinite(n)) return n;
  }
  return text;
}

/** Parse a YAML document into a plain JS object (returns `{}` when empty or non-mapping). */
export function parseYamlLite(source: string): YamlObject {
  const physical = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const lines: RawLine[] = [];
  let skipBlockIndent: number | undefined;

  for (const rawLine of physical) {
    const expanded = rawLine.replace(/\t/gu, "  ");
    const trimmedAll = expanded.trim();
    if (trimmedAll === "" || trimmedAll === "---" || trimmedAll === "...") continue;
    const indent = expanded.length - expanded.trimStart().length;

    // Skip body lines of literal/folded block scalars (`|`, `>`, `|-`, `>-`) cleanly.
    if (skipBlockIndent !== undefined) {
      if (indent > skipBlockIndent) continue;
      skipBlockIndent = undefined;
    }

    const cleaned = stripInlineComment(expanded.trimStart());
    if (cleaned === "") continue;
    lines.push({ indent, text: cleaned });

    const colon = findColonIndex(cleaned);
    if (colon > 0) {
      const rhs = cleaned.slice(colon + 1).trim();
      if (/^[|>][+-]?\d*$/u.test(rhs)) {
        skipBlockIndent = indent;
      }
    }
  }

  let cursor = 0;

  const parseBlock = (minIndent: number): YamlValue => {
    if (cursor >= lines.length || lines[cursor]!.indent < minIndent) return {};
    const baseIndent = lines[cursor]!.indent;
    const isSeq = lines[cursor]!.text === "-" || lines[cursor]!.text.startsWith("- ");
    if (isSeq) return parseSequence(baseIndent);
    return parseMapping(baseIndent);
  };

  const parseSequence = (baseIndent: number): YamlValue[] => {
    const arr: YamlValue[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.indent < baseIndent) break;
      if (line.indent > baseIndent) {
        cursor += 1;
        continue;
      }
      if (line.text !== "-" && !line.text.startsWith("- ")) break;
      const rest = line.text === "-" ? "" : line.text.slice(2).trim();
      cursor += 1;
      if (rest === "") {
        if (cursor < lines.length && lines[cursor]!.indent > baseIndent) {
          arr.push(parseBlock(lines[cursor]!.indent));
        } else {
          arr.push(null);
        }
        continue;
      }
      const colon = findColonIndex(rest);
      if (colon > 0) {
        const key = unquoteKey(rest.slice(0, colon));
        const valRaw = rest.slice(colon + 1).trim();
        const itemObj: YamlObject = {};
        if (valRaw === "" || /^[|>][+-]?\d*$/u.test(valRaw)) {
          if (cursor < lines.length && lines[cursor]!.indent > baseIndent + 2) {
            itemObj[key] = parseBlock(lines[cursor]!.indent);
          } else {
            itemObj[key] = "";
          }
        } else {
          itemObj[key] = parseYamlScalar(valRaw);
        }
        if (cursor < lines.length && lines[cursor]!.indent > baseIndent) {
          const extra = parseMapping(lines[cursor]!.indent);
          Object.assign(itemObj, extra);
        }
        arr.push(itemObj);
      } else {
        arr.push(parseYamlScalar(rest));
      }
    }
    return arr;
  };

  const parseMapping = (baseIndent: number): YamlObject => {
    const obj: YamlObject = {};
    while (cursor < lines.length) {
      const line = lines[cursor]!;
      if (line.indent < baseIndent) break;
      if (line.indent > baseIndent) {
        cursor += 1;
        continue;
      }
      if (line.text === "-" || line.text.startsWith("- ")) break;
      const colon = findColonIndex(line.text);
      if (colon <= 0) {
        cursor += 1;
        continue;
      }
      const key = unquoteKey(line.text.slice(0, colon));
      const rhs = line.text.slice(colon + 1).trim();
      cursor += 1;
      if (key === "") continue;
      if (/^[|>][+-]?\d*$/u.test(rhs)) {
        obj[key] = "";
        continue;
      }
      if (rhs === "") {
        if (cursor < lines.length && lines[cursor]!.indent > baseIndent) {
          obj[key] = parseBlock(lines[cursor]!.indent);
        } else if (
          cursor < lines.length &&
          lines[cursor]!.indent === baseIndent &&
          (lines[cursor]!.text === "-" || lines[cursor]!.text.startsWith("- "))
        ) {
          // YAML allows sequence items at the same indent as their parent mapping key.
          obj[key] = parseSequence(baseIndent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseYamlScalar(rhs);
      }
    }
    return obj;
  };

  const root = parseBlock(0);
  return root !== null && typeof root === "object" && !Array.isArray(root)
    ? (root as YamlObject)
    : {};
}
