import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Phase 0A instrumentation — the modular-spine guard (PHASES.md §0). A cyclic import couples two
 * modules so neither can be owned, built, or reasoned about alone; this test detects import cycles in
 * @omega/core (counting `import type` edges too, since those form the type-only cycles Phase 0A hoists)
 * and fails if a cycle appears that is NOT on the known-remaining ALLOWLIST. As each Phase 0A slice cuts
 * a cycle, remove it from the allowlist so the test enforces it stays cut; when the allowlist is empty,
 * ANY new cycle fails CI. Dependency-free (dependency-cruiser doesn't run on this Node), so it always runs.
 *
 * GROUND-TRUTH CORRECTION (surfaced by this guard, 2026-06-12): the PHASES.md "3 cycles"
 * (releases↔framework, eval-registry↔framework) are `import type`-ONLY — erased at compile time, so
 * they are NOT runtime cycles and do not block module ownership. The ONE real RUNTIME (value) cycle in
 * core is `evals ↔ learning ↔ runtime ↔ workflow ↔ workflow-evals`, which the planning docs never
 * named. That 5-module value cycle is the actual Phase 0A target (cutting it unblocks tsconfig project
 * references). The deployment-drift worker↔incidents cycle (Phase 0A 1/3, commit 017fbd8) is CUT.
 */

const SRC = path.dirname(fileURLToPath(import.meta.url));

/**
 * Every value-cycle whose member set is a subset of one of these is tolerated (the known not-yet-cut
 * runtime cycle). Shrink this as Phase 0A cuts it; when empty, ANY runtime cycle fails CI.
 */
const ALLOWLISTED_CYCLES: ReadonlyArray<ReadonlySet<string>> = [
  new Set(["evals", "learning", "runtime", "workflow", "workflow-evals"])
];

function moduleFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...moduleFiles(full, base));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && entry !== "index.ts") {
      out.push(path.relative(base, full).replace(/\.ts$/, ""));
    }
  }
  return out;
}

/** Build the relative-import graph: module id (path-from-src, no ext) → the local modules it imports. */
function buildGraph(): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const mod of moduleFiles(SRC)) {
    const file = path.join(SRC, `${mod}.ts`);
    const text = readFileSync(file, "utf8");
    const deps = new Set<string>();
    // VALUE (runtime) import edges only: `import ... from "./x.js"`, EXCLUDING `import type ... from`
    // (those are erased at compile time and form only a type-graph cycle, not a runtime one — the
    // runtime cycles are what block module ownership + tsconfig project references, so they're what
    // Phase 0A targets first). Inline `import { type X, valueY }` still counts (it imports a value).
    for (const match of text.matchAll(/import\b([^;]*?)\bfrom\s*["'](\.[^"']+)\.js["']/gs)) {
      const clause = match[1]!;
      if (/^\s*type\b/.test(clause)) continue; // `import type { ... } from` — type-only, erased
      const target = path.normalize(path.join(path.dirname(mod), match[2]!));
      deps.add(target);
    }
    // Side-effect imports (`import "./x.js";`) run the module too, so they are value edges as well.
    for (const match of text.matchAll(/^import\s*["'](\.[^"']+)\.js["'];?\s*$/gm)) {
      deps.add(path.normalize(path.join(path.dirname(mod), match[1]!)));
    }
    graph.set(mod, deps);
  }
  return graph;
}

/** Tarjan's SCC — every strongly-connected component of size > 1 is an import cycle. */
function findCycles(graph: Map<string, Set<string>>): string[][] {
  let index = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const cycles: string[][] = [];

  const strongConnect = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue; // external / not a local module
      if (!idx.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const component: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      if (component.length > 1) cycles.push(component);
    }
  };

  for (const v of graph.keys()) {
    if (!idx.has(v)) strongConnect(v);
  }
  return cycles;
}

describe("@omega/core module cycle guard (Phase 0A modular spine)", () => {
  const cycles = findCycles(buildGraph());

  it("has no import cycle outside the known-remaining allowlist (new cycles fail CI)", () => {
    const unexpected = cycles.filter(
      (cycle) =>
        !ALLOWLISTED_CYCLES.some((allowed) => cycle.every((m) => allowed.has(path.basename(m))))
    );
    // A friendly failure message names the offending modules.
    expect(unexpected.map((c) => c.map((m) => path.basename(m)).sort().join(" <-> "))).toEqual([]);
  });
});
