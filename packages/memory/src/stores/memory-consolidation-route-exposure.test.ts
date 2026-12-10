// Consolidation safety: no serve, studio or HTTP route source passes `allowUnfencedRestore` through, or applies a
// consolidation receipt or rollback at all (so none can take `identity.orgId` for one from a request body or query), and none
// reads the two administrator snapshot reads (`createMemoryConsolidationCurrentBundle`, `restoreMemoryConsolidationCandidateIfCurrent`),
// which list every tenant's records, so a route cannot hand that bundle, or a value derived from it, to a caller.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// A static scan of these directories (relative to the repository root), recursively, excluding test files:
const ROUTE_DIRECTORIES = [
  "packages/agent-server/src",
  "packages/studio/src",
  "packages/studio-adapter-bridge/src",
  "packages/studio-adapter-omega-agents/src",
  "packages/studio-protocol/src",
  "packages/studio-ui/src",
  "packages/gateway/src",
  "packages/hub/src",
  "packages/managed-client/src",
  "packages/bridge-runtime-node/src"
] as const;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const FORBIDDEN = /allowUnfencedRestore|applyMemoryConsolidationReceipt|applyMemoryConsolidationRollback|createMemoryConsolidationCurrentBundle|restoreMemoryConsolidationCandidateIfCurrent/;

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    if (name === "node_modules" || name === "dist") return [];
    const full = path.join(directory, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.(test|spec)\./.test(name) ? [full] : [];
  });
}

describe("no route source reaches the unfenced opt-out or a consolidation apply", () => {
  it("scans every route directory and finds sources in each", () => {
    for (const directory of ROUTE_DIRECTORIES) {
      expect(sources(path.join(ROOT, directory)).length, directory).toBeGreaterThan(0);
    }
  });
  it("flags each name it forbids, including the two administrator snapshot reads", () => {
    for (const name of ["allowUnfencedRestore", "applyMemoryConsolidationReceipt", "applyMemoryConsolidationRollback",
      "createMemoryConsolidationCurrentBundle", "restoreMemoryConsolidationCandidateIfCurrent"]) {
      expect(FORBIDDEN.test(`const x = ${name}(memory);`), name).toBe(true);
    }
  });
  it("names neither allowUnfencedRestore, a consolidation apply or rollback, nor an administrator snapshot read in any of them", () => {
    const hits = ROUTE_DIRECTORIES.flatMap((directory) => sources(path.join(ROOT, directory))).filter((file) => FORBIDDEN.test(readFileSync(file, "utf8")));
    expect(hits.map((file) => path.relative(ROOT, file))).toEqual([]);
  });
});
