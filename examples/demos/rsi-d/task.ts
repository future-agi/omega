// The task family of the population demo: `parseDuration(text)` turns "1h 30m" into seconds.
//
// Everything here is plain, deterministic code. The evaluator runs 12 fixed checks against a version
// of the function and scores it by how many pass. The demo keeps a new version only when this
// evaluator scores it higher than the version it replaces.
import { runInNewContext } from "node:vm";

/** One deterministic check: call the function with `input`, expect exactly `want`. */
export interface Check {
  readonly name: string;
  readonly input: unknown;
  readonly want: number | null;
}

export const CHECKS: readonly Check[] = [
  { name: "seconds", input: "45s", want: 45 },
  { name: "minutes", input: "2m", want: 120 },
  { name: "hours", input: "1h", want: 3600 },
  { name: "hours and minutes", input: "1h30m", want: 5400 },
  { name: "outer spaces", input: " 10s ", want: 10 },
  { name: "spaces between parts", input: "1h 30m 15s", want: 5415 },
  { name: "decimal number", input: "1.5h", want: 5400 },
  { name: "empty text is null", input: "", want: null },
  { name: "unknown text is null", input: "abc", want: null },
  { name: "a number is null", input: 42, want: null },
  { name: "days", input: "2d", want: 172800 },
  { name: "upper-case unit", input: "10S", want: 10 }
];

export const GOAL =
  "parseDuration(text): turn a duration such as \"1h 30m\" into a number of seconds. " +
  "Units s, m, h, d. Return null for anything that is not a duration. Never throw.";

/** The evaluator's verdict on one version. */
export interface Score {
  /** The version compiled to a function. */
  readonly loads: boolean;
  readonly passed: number;
  readonly total: number;
  readonly failed: readonly string[];
}

/**
 * Run every check against `source` (a JavaScript function expression). Each call runs in its own
 * `node:vm` context with a 200 ms limit, so a version that loops forever fails that check. This is
 * NOT a security boundary: a version is code, and it runs in this process.
 */
export function scoreSource(source: string): Score {
  const failed: string[] = [];
  try {
    // The newline lets a version end in a `//` comment.
    runInNewContext(`(${source}\n)`, {}, { timeout: 200 });
  } catch {
    return { loads: false, passed: 0, total: CHECKS.length, failed: CHECKS.map((c) => c.name) };
  }
  for (const check of CHECKS) {
    let ok = false;
    try {
      const got = runInNewContext(`(${source}\n)(input)`, { input: check.input }, { timeout: 200 }) as unknown;
      ok = got === check.want;
    } catch {
      ok = false;
    }
    if (!ok) failed.push(check.name);
  }
  return { loads: true, passed: CHECKS.length - failed.length, total: CHECKS.length, failed };
}

/** The evaluator the improvement loops use: fitness is the share of checks that pass. */
export function createDurationEvaluator() {
  const cache = new Map<string, Score>();
  const score = (source: string): Score => {
    let found = cache.get(source);
    if (found === undefined) {
      found = scoreSource(source);
      cache.set(source, found);
    }
    return found;
  };
  return {
    score,
    evaluate: async (source: string) => {
      const s = score(source);
      return { passes: s.loads, fitness: s.passed / s.total };
    }
  };
}

// ---------------------------------------------------------------------------------------------
// The scripted coder (`--scripted`): no model. Each island owns a fixed list of edits. A version
// records the edits it holds in its first comment line, and the coder proposes the first edit of
// its list that would change the version. This is how the demo runs with no key and no network.
// ---------------------------------------------------------------------------------------------

/** One edit a scripted coder can make. */
export interface Edit {
  readonly id: string;
  readonly note: string;
  /** The features after the edit, or undefined when the edit does not apply. */
  apply(features: ReadonlySet<string>): Set<string> | undefined;
}

const add = (id: string, note: string, needs?: string): Edit => ({
  id,
  note,
  apply: (f) => (f.has(id) || (needs !== undefined && !f.has(needs)) ? undefined : new Set([...f, id]))
});

/** The edits of each island, in the order its coder tries them. */
export const SCRIPTED_EDITS: Readonly<Record<string, readonly Edit[]>> = {
  units: [
    add("minutes", "add the minutes unit (m)"),
    add("hours", "add the hours unit (h)"),
    add("days", "add the days unit (d)"),
    add("minutes-typo", "store a minute as 100 seconds (a typo)", "minutes")
  ],
  input: [
    add("guard", "return null when the input is not a string"),
    add("empty", "return null when no part was read"),
    add("trim", "trim spaces around the text"),
    add("case", "read units in any letter case")
  ],
  format: [
    add("spaces", "allow spaces between parts"),
    add("plus-sign", "allow a leading + on each number"),
    add("decimals", "allow decimal numbers such as 1.5")
  ]
};

const HEADER = /^\(text\) => \{\n {2}\/\/ edits: (.*)\n/;

/** The edits a scripted version holds (empty for a version without the header). */
export function featuresOf(source: string): Set<string> {
  const match = HEADER.exec(source);
  if (match === null || match[1] === "none") return new Set();
  return new Set(match[1]!.split(", "));
}

/** The source of the version that holds `features`. */
export function buildSource(features: Iterable<string>): string {
  const f = new Set(features);
  const units: Record<string, number> = { s: 1 };
  if (f.has("minutes")) units.m = f.has("minutes-typo") ? 100 : 60;
  if (f.has("hours")) units.h = 3600;
  if (f.has("days")) units.d = 86400;
  const sign = f.has("plus-sign") ? "\\+?" : "";
  const num = f.has("decimals") ? "\\d+(?:\\.\\d+)?" : "\\d+";
  const gap = f.has("spaces") ? "\\s*" : "";
  const listed = [...f].sort();
  const lines = [
    "(text) => {",
    `  // edits: ${listed.length === 0 ? "none" : listed.join(", ")}`,
    ...(f.has("guard") ? ["  if (typeof text !== \"string\") return null;"] : []),
    "  let rest = text;",
    ...(f.has("trim") ? ["  rest = rest.trim();"] : []),
    ...(f.has("case") ? ["  rest = rest.toLowerCase();"] : []),
    `  const units = ${JSON.stringify(units)};`,
    `  const part = /${sign}(${num})([a-z])${gap}/y;`,
    "  let total = 0;",
    "  let parts = 0;",
    "  while (part.lastIndex < rest.length) {",
    "    const m = part.exec(rest);",
    "    if (m === null || !(m[2] in units)) return null;",
    "    total += Number(m[1]) * units[m[2]];",
    "    parts += 1;",
    "  }",
    ...(f.has("empty") ? ["  if (parts === 0) return null;"] : []),
    "  return total;",
    "}"
  ];
  return lines.join("\n");
}

/** The first version every island starts from: it reads seconds only. */
export const START_SOURCE = buildSource([]);

/**
 * The next edit a scripted island proposes for `source`, or undefined when it has none left. `skip`
 * holds the edits this island already saw discarded on this same version, so it tries another.
 */
export function nextScriptedEdit(
  island: string,
  source: string,
  skip: ReadonlySet<string> = new Set()
): { source: string; note: string; id: string } | undefined {
  const features = featuresOf(source);
  for (const edit of SCRIPTED_EDITS[island] ?? []) {
    if (skip.has(edit.id)) continue;
    const next = edit.apply(features);
    if (next !== undefined) return { source: buildSource(next), note: edit.note, id: edit.id };
  }
  return undefined;
}
