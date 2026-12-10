/**
 * Reading and writing reference shards, shared by the Python, CLI and HTTP extractors (Lane B).
 *
 * Output is deterministic: object keys are sorted recursively, arrays keep the order the extractor gave
 * them (extractors sort arrays by id), two spaces of indentation, a trailing newline, no timestamps and no
 * absolute paths. `--check` compares against what is on disk and ignores only `source.commit`, so a
 * commit that changes nothing in the API does not make a shard stale.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Codepoint order, the only ordering rule (locale-dependent localeCompare would differ between machines). */
export const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, canonical(value[key])])
    );
  }
  return value;
}

export function stableJson(value) {
  return `${JSON.stringify(canonical(value), null, 2)}\n`;
}

/** The checked-out commit of `repoRoot` (40 hex), or `override` when the caller pins one. */
export function gitCommit(repoRoot, override) {
  if (override) return override;
  return execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

/** Shard file inside `out`: `python:omega-agents` -> `<out>/python/omega-agents.json`. */
export function shardPath(out, shard) {
  const [language, slug] = shard.package.id.split(":");
  return path.join(out, language, `${slug}.json`);
}

function withoutCommit(text) {
  const parsed = JSON.parse(text);
  if (parsed.source) parsed.source.commit = "";
  return stableJson(parsed);
}

/**
 * Write shards, or in check mode compare them. Returns { written, unchanged, stale: [{file, reason}] }.
 * Without `out` nothing is written or compared (the reference driver writes the shards itself).
 */
export function writeShards({ out, shards, check = false }) {
  const result = { written: [], unchanged: [], stale: [] };
  if (!out) return result;
  for (const shard of shards) {
    const file = shardPath(out, shard);
    const text = stableJson(shard);
    const previous = existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (previous === text) {
      result.unchanged.push(file);
      continue;
    }
    if (check) {
      if (previous === undefined) result.stale.push({ file, reason: "missing" });
      else if (withoutCommit(previous) !== withoutCommit(text)) result.stale.push({ file, reason: "differs from regenerated output" });
      else result.unchanged.push(file);
      continue;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text, "utf8");
    result.written.push(file);
  }
  return result;
}

/** Count symbols and documented symbols of a shard (for the lane report and coverage lines). */
export function coverage(shard) {
  const symbols = shard.symbols.length;
  const undocumented = shard.symbols.filter((s) => !s.doc?.summary && !s.doc?.markdown).length;
  return { symbols, undocumented, members: shard.symbols.reduce((n, s) => n + (s.members?.length ?? 0), 0) };
}
