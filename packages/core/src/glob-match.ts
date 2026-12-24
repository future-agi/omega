/**
 * Glob file-pattern matching (`omega-glob-match/v0`).
 *
 * Omega's file tools (`file_list`) could enumerate paths but had no pattern filter — the glob
 * capability every file-search tool needs. `matchGlob(pattern, paths)` returns the subset of `paths`
 * matching the glob, preserving input order. Supports `*` (any run except `/`), `**` (crosses `/`,
 * including zero segments), `?` (one non-`/` char), `[abc]`/`[a-z]` classes, `{js,ts}` brace
 * alternation, and literal characters (regex metachars matched literally). Pure / deterministic /
 * fail-soft (returns `[]` on odd input, never throws).
 *
 * Provenance: the matching algorithm was written by Omega's own self-improvement loop — claude-opus-4-8 self-improved
 * an empty seed against a glob-semantics spec test (fitness 0.0 -> 1.0; 11/11 checks incl. `**` zero-seg,
 * char classes, brace alt, dot-as-literal), then promoted here with types + a vitest. Multi-model self-improvement:
 * the run fell back from gpt-5.5 (transient OpenAI 502) to Claude with no logic change — the loop is
 * model-agnostic. The framework using recursive self-improvement to build its own missing capabilities.
 */

export const OMEGA_GLOB_MATCH_PROTOCOL = "omega-glob-match/v0" as const;

/** Cap on concrete patterns from brace expansion; exceeding it fails soft to `[]`. */
const MAX_BRACE_EXPANSIONS = 1024;

/** Expand `{a,b}` brace alternations (top-level + nested) into concrete patterns. */
function expandBraces(pattern: string): string[] {
  const idx = pattern.indexOf("{");
  if (idx === -1) return [pattern];
  let depth = 0;
  let close = -1;
  for (let i = idx; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [pattern];
  const before = pattern.slice(0, idx);
  const after = pattern.slice(close + 1);
  const inner = pattern.slice(idx + 1, close);
  const parts: string[] = [];
  let d = 0;
  let cur = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] as string;
    if (ch === "{") {
      d += 1;
      cur += ch;
    } else if (ch === "}") {
      d -= 1;
      cur += ch;
    } else if (ch === "," && d === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  const rest = expandBraces(after);
  if (rest.length === 0) return [];
  const results: string[] = [];
  for (const p of parts) {
    const expanded = expandBraces(p);
    if (expanded.length === 0) return [];
    for (const e of expanded) {
      for (const r of rest) {
        results.push(before + e + r);
        if (results.length > MAX_BRACE_EXPANSIONS) return [];
      }
    }
  }
  return results;
}

function escapeLiteral(c: string): string {
  return c.replace(/[.+^$()|\\]/g, "\\$&");
}

/** Compile a single (brace-free) glob into an anchored RegExp. */
function compile(pattern: string): RegExp {
  let re = "";
  let i = 0;
  const n = pattern.length;
  while (i < n) {
    const c = pattern[i] as string;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        let j = i;
        while (pattern[j] === "*") j += 1;
        if (pattern[j] === "/") {
          // `a/**/b` -> `a/(?:.*/)?b` — `**` crosses `/`, zero segments allowed.
          // Consecutive `**/` is the same as one `**/`; emitting `(?:.*/)?` per segment
          // backtracks catastrophically on a non-matching deep path.
          re += "(?:.*/)?";
          i = j + 1;
          while (i < n && pattern[i] === "*") {
            let k = i;
            while (k < n && pattern[k] === "*") k += 1;
            if (k - i >= 2 && pattern[k] === "/") i = k + 1;
            else break;
          }
        } else {
          re += ".*";
          i = j;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else if (c === "[") {
      let j = i + 1;
      let cls = "";
      if (pattern[j] === "!" || pattern[j] === "^") {
        cls += "^";
        j += 1;
      }
      while (j < n && pattern[j] !== "]") {
        const ch = pattern[j] as string;
        if (ch === "\\") {
          cls += "\\" + (pattern[j + 1] ?? "");
          j += 2;
        } else if (ch === "-") {
          cls += "-";
          j += 1;
        } else {
          cls += ch.replace(/[\]\\^]/g, "\\$&");
          j += 1;
        }
      }
      if (j < n && pattern[j] === "]") {
        re += "[" + cls + "]";
        i = j + 1;
      } else {
        // Unterminated class — treat `[` literally.
        re += "\\[";
        i += 1;
      }
    } else {
      re += escapeLiteral(c);
      i += 1;
    }
  }
  return new RegExp("^" + re + "$");
}

/**
 * Return the subset of `paths` matching the glob `pattern`, in input order. Fail-soft: returns `[]`
 * for a non-array `paths` or non-string `pattern`, skips non-string entries, never throws.
 */
export function matchGlob(pattern: string, paths: readonly string[]): string[] {
  if (!Array.isArray(paths)) return [];
  if (typeof pattern !== "string") return [];
  let regexes: RegExp[];
  try {
    regexes = expandBraces(pattern).map(compile);
  } catch {
    return [];
  }
  return paths.filter((p) => typeof p === "string" && regexes.some((r) => r.test(p)));
}
