/**
 * Import scan: which files under docs/ and examples/ import which exported names, joined to reference
 * symbol ids by (import path, name). Minimal first piece of the usages module: it feeds the ranking
 * of undocumented symbols by real use. Node built-ins only.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const SKIP = new Set(["node_modules", "dist", ".git"]);
const FILE = /\.(ts|tsx|mts|mjs|js|md)$/;

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (FILE.test(entry.name)) yield full;
  }
}

const IMPORT = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;

/** `Map<"importPath\0name", Set<repo-relative file>>` over the given roots. */
export function scanImports(repoRoot, roots = ["examples", "docs/public-docs"]) {
  const uses = new Map();
  for (const root of roots) {
    const dir = path.join(repoRoot, root);
    try {
      for (const file of walk(dir)) {
        const text = readFileSync(file, "utf8");
        for (const m of text.matchAll(IMPORT)) {
          if (!m[2].startsWith("@")) continue;
          for (const part of m[1].split(",")) {
            const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
            if (!name) continue;
            const key = `${m[2]}\0${name}`;
            if (!uses.has(key)) uses.set(key, new Set());
            uses.get(key).add(path.relative(repoRoot, file).split(path.sep).join("/"));
          }
        }
      }
    } catch {
      // a missing root simply has no uses
    }
  }
  return uses;
}

/** Undocumented symbols ranked by the number of files that import them (by symbol id, not name). */
export function rankUndocumented(shards, uses, isDocumented) {
  const rows = [];
  for (const shard of shards) {
    for (const s of shard.symbols) {
      if (isDocumented(s)) continue;
      const files = new Set();
      for (const p of s.importPaths ?? []) for (const f of uses.get(`${p}\0${s.name}`) ?? []) files.add(f);
      if (files.size > 0) rows.push({ id: s.id, name: s.name, kind: s.kind, files: files.size });
    }
  }
  return rows.sort((a, b) => b.files - a.files || (a.id < b.id ? -1 : 1));
}
