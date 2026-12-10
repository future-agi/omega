// Minimal TOML-subset reader for Terminal-Bench 2.0 task.toml files.
//
// One concern: turn a `task.toml` (schema_version "1.1") into the handful of fields the adapter
// needs. There is intentionally NO toml dependency in the monorepo and we are not adding one, so
// this reads only the subset TB2 emits: `[section]` / `[section.sub]` headers, `[[array.of.tables]]`
// headers (contents skipped), and `key = value` where value is a basic/literal string, a number, a
// boolean, or a `[array, of, strings]`. It is TOLERANT by contract: unknown keys and unparseable
// lines are ignored, missing keys come back `undefined`, and it never throws on odd syntax.
//
// The one subtlety that forces section tracking: `timeout_sec` appears under BOTH `[agent]` and
// `[verifier]`, so we disambiguate by the current section header, never by first/last-wins.

/** The fields the TB2 adapter reads from a task.toml; every field is optional and absent-when-missing. */
export interface Tb2TaskMeta {
  readonly name?: string;
  readonly description?: string;
  readonly dockerImage?: string;
  readonly agentTimeoutSec?: number;
  readonly verifierTimeoutSec?: number;
  readonly difficulty?: string;
  readonly category?: string;
}

type TomlScalar = string | number | boolean | readonly string[];

/** Parse the subset of a TB2 task.toml the adapter needs. Never throws. */
export function parseTb2TaskToml(text: string): Tb2TaskMeta {
  const meta: {
    name?: string;
    description?: string;
    dockerImage?: string;
    agentTimeoutSec?: number;
    verifierTimeoutSec?: number;
    difficulty?: string;
    category?: string;
  } = {};
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).trim();
    if (line === "") {
      continue;
    }
    const arrayTable = /^\[\[(.+)\]\]$/.exec(line);
    if (arrayTable !== null) {
      // [[array.of.tables]] (e.g. [[task.authors]]) — a distinct section whose keys we never read.
      section = `[[${arrayTable[1]!.trim()}]]`;
      continue;
    }
    const table = /^\[(.+)\]$/.exec(line);
    if (table !== null) {
      section = table[1]!.trim();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) {
      continue; // tolerate any non key=value line
    }
    const key = line.slice(0, eq).trim();
    const value = parseScalar(line.slice(eq + 1).trim());
    if (value === undefined) {
      continue;
    }
    assign(meta, section, key, value);
  }
  return meta;
}

function assign(meta: Record<string, unknown>, section: string, key: string, value: TomlScalar): void {
  if (section === "task") {
    if (key === "name" && typeof value === "string") {
      meta["name"] = value;
    } else if (key === "description" && typeof value === "string") {
      meta["description"] = value;
    }
    return;
  }
  if (section === "metadata") {
    if (key === "difficulty" && typeof value === "string") {
      meta["difficulty"] = value;
    } else if (key === "category" && typeof value === "string") {
      meta["category"] = value;
    }
    return;
  }
  if (section === "agent" && key === "timeout_sec" && typeof value === "number") {
    meta["agentTimeoutSec"] = value;
    return;
  }
  if (section === "verifier" && key === "timeout_sec" && typeof value === "number") {
    meta["verifierTimeoutSec"] = value;
    return;
  }
  if (section === "environment" && key === "docker_image" && typeof value === "string") {
    meta["dockerImage"] = value;
  }
}

/** Drop a trailing `# comment`, but only when the `#` is OUTSIDE a quoted string. */
function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw: string): TomlScalar | undefined {
  if (raw === "") {
    return undefined;
  }
  if (raw.startsWith('"')) {
    return parseBasicString(raw);
  }
  if (raw.startsWith("'")) {
    return parseLiteralString(raw);
  }
  if (raw.startsWith("[")) {
    return parseStringArray(raw);
  }
  if (raw === "true") {
    return true;
  }
  if (raw === "false") {
    return false;
  }
  if (/^[+-]?\d[\d_]*(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) {
    const n = Number(raw.replace(/_/g, ""));
    if (Number.isFinite(n)) {
      return n;
    }
  }
  return raw; // tolerant fallback: keep the raw token as a string
}

function parseBasicString(raw: string): string | undefined {
  const end = raw.lastIndexOf('"');
  if (end <= 0) {
    return undefined;
  }
  return raw.slice(1, end).replace(/\\(["\\ntr])/g, (_match, c: string) => {
    switch (c) {
      case "n":
        return "\n";
      case "t":
        return "\t";
      case "r":
        return "\r";
      default:
        return c; // \" and \\ collapse to the bare char
    }
  });
}

function parseLiteralString(raw: string): string | undefined {
  const end = raw.lastIndexOf("'");
  if (end <= 0) {
    return undefined;
  }
  return raw.slice(1, end);
}

function parseStringArray(raw: string): readonly string[] {
  const end = raw.lastIndexOf("]");
  const inner = end > 0 ? raw.slice(1, end) : raw.slice(1);
  const items: string[] = [];
  for (const part of inner.split(",")) {
    const token = part.trim();
    if (token === "") {
      continue;
    }
    const value = token.startsWith('"')
      ? parseBasicString(token)
      : token.startsWith("'")
        ? parseLiteralString(token)
        : token;
    if (value !== undefined) {
      items.push(value);
    }
  }
  return items;
}
