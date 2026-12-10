import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { FaissMemoryStore, faissIndexTotal, loadFaissIndexConstructor, type FaissIndex } from "./memory-faiss.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the FAISS driver: the conformance kit against the REAL engine,
 * in-process. **OPTIONAL-DEP KIT-PASS** — never blended with the daemon-proven rows or the (FAKE)
 * rows (see `memory-optional-dependency.ts`).
 *
 * `faiss-napi` is an OPTIONAL peer dependency and is deliberately not installed in this repository,
 * so this suite skips here by default and the skip is visible. To run it, install OUTSIDE the
 * repository — the tree must not gain native blobs:
 *
 *   mkdir -p ~/backends-optdep-out/pkgs && cd ~/backends-optdep-out/pkgs
 *   npm init -y && npm install faiss-napi@0.10.3
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-faiss.optdep.test.ts
 *
 * Note the install caveat the driver header states: `faiss-napi` installs through a
 * `prebuild-install` INSTALL SCRIPT. An npm configured to block install scripts will leave the
 * package present but binary-less, which this suite would see as unresolvable and skip.
 */

const MODULE_BASE = process.env["OMEGA_TEST_OPTDEP_MODULES"] ?? join(homedir(), "backends-optdep-out", "pkgs");

function resolveOptional(packageName: string): string | undefined {
  try {
    return createRequire(join(MODULE_BASE, "resolver.cjs")).resolve(packageName);
  } catch {
    return undefined;
  }
}

const RESOLVED = resolveOptional("faiss-napi") ?? resolveOptional("@vectorsearch/faiss");
const loadModule = async () => import(pathToFileURL(RESOLVED ?? "").href);

const EMBEDDER = createForgeEmbedder(32);
const LEGS = { embedder: EMBEDDER, graph: true, lexical: true } as const;

function freshSidecar(): string {
  return join(mkdtempSync(join(tmpdir(), "optdep-faiss-")), "store.json");
}

describe("faissIndexTotal (no package needed)", () => {
  it("reads the count from either binding's shape, because the two genuinely differ", () => {
    // `faiss-napi` exposes getNTotal() AND an ntotal getter; `@vectorsearch/faiss` exposes ntotal()
    // as a method. Reading it naively yields "idx.ntotal is not a function" on one of them.
    expect(faissIndexTotal({ getNTotal: () => 7 } as unknown as FaissIndex)).toBe(7);
    expect(faissIndexTotal({ ntotal: () => 5 } as unknown as FaissIndex)).toBe(5);
    expect(faissIndexTotal({ ntotal: 3 } as unknown as FaissIndex)).toBe(3);
    expect(faissIndexTotal({} as unknown as FaissIndex)).toBe(0);
  });
});

describe.skipIf(RESOLVED === undefined)("FaissMemoryStore conformance (real engine)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const paths = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "faiss-optdep",
        legs: "options",
        create: async (legs, bundle) => {
          const path = freshSidecar();
          const store = await FaissMemoryStore.open(path, { ...legs, loadModule });
          paths.set(store, path);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted `exact` string by 1e-9 by rewriting the
        // sidecar FILE directly — never through the store's API — so a green base arm is provably
        // reading what is stored rather than a shadow this process kept. The sidecar is the store of
        // record here (FAISS holds only the float32 index), so this is the right file to corrupt.
        perturbStoredVector: async (store, recordId) => {
          const path = paths.get(store);
          if (path === undefined) {
            return false;
          }
          const sidecar = JSON.parse(readFileSync(path, "utf8")) as {
            records: unknown[];
            vectors: { space: string; id: string; exact: string }[];
          };
          const row = sidecar.vectors.find((entry) => entry.id === recordId);
          if (row === undefined) {
            return false;
          }
          const vector = JSON.parse(row.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          row.exact = JSON.stringify(vector);
          writeFileSync(path, JSON.stringify(sidecar), "utf8");
          return true;
        }
      },
      LEGS
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.legsMode).toBe("full");
    expect(report.arms.filter((arm) => arm.ok).length).toBe(report.arms.length);
    expect(report.arms.some((arm) => arm.arm === "F-stored-perturb" && arm.ok)).toBe(true);
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 180_000);

  it("holds the EXACT float64 vector itself, because FAISS stores float32", async () => {
    // This is the design fact the whole driver follows from, asserted rather than assumed: the
    // native index truncates, so a driver reading vectors back out of FAISS could never be
    // byte-identical. Measured directly on the engine here.
    const IndexConstructor = await loadFaissIndexConstructor({ loadModule });
    const value = 0.12345678901234568;
    const index = new IndexConstructor(2) as FaissIndex & { reconstruct?: (i: number) => number[] };
    index.add([value, 0]);
    expect(faissIndexTotal(index)).toBe(1);
    if (typeof index.reconstruct === "function") {
      expect(index.reconstruct(0)[0]).not.toBe(value);
    }

    // And the store, over the same value, returns it intact — from the sidecar, not from FAISS.
    const store = await FaissMemoryStore.open(freshSidecar(), { ...LEGS, loadModule });
    const record = {
      id: "rec-verbatim",
      scope: "agent" as const,
      agentId: "a",
      content: "café résumé — 0.12345678901234568",
      importance: value,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z"
    };
    await store.putExact(record);
    const [back] = await store.list("agent");
    expect(JSON.stringify(back)).toBe(JSON.stringify(record));
  }, 60_000);

  it("persists records and vectors across a REOPEN, re-embedding nothing", async () => {
    const path = freshSidecar();
    const first = await FaissMemoryStore.open(path, { ...LEGS, loadModule });
    await first.put({ scope: "agent", agentId: "a", content: "the Reykjavik supplier audit", tags: [], importance: 0.7 });
    await first.put({ scope: "agent", agentId: "a", content: "quarterly ledger reconciliation", tags: [], importance: 0.6 });
    expect(await first.indexVectors()).toBe(2);

    const second = await FaissMemoryStore.open(path, { ...LEGS, loadModule });
    expect(await second.indexVectors()).toBe(0);
    const found = await second.search({ text: "Reykjavik audit", scopes: ["agent"], agentId: "a", limit: 5 });
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.record.content).toContain("Reykjavik");
    const third = await second.put({ scope: "agent", agentId: "a", content: "cold-chain packaging recall", tags: [], importance: 0.5 });
    expect((await second.list("agent")).map((record) => record.id).indexOf(third.id)).toBe(2);
  }, 120_000);

  it("never serves a vector embedded in ANOTHER embedder's space", async () => {
    const path = freshSidecar();
    const first = await FaissMemoryStore.open(path, { embedder: createForgeEmbedder(32), lexical: null, loadModule });
    await first.put({ scope: "agent", agentId: "a", content: "xenolith brecciation", tags: [], importance: 0.5 });
    expect(await first.indexVectors()).toBe(1);

    const other = createForgeEmbedder(32);
    Object.defineProperty(other, "id", { value: "forge-other-space", configurable: true });
    const second = await FaissMemoryStore.open(path, { embedder: other, lexical: null, loadModule });
    expect(await second.indexVectors()).toBe(1);
  }, 60_000);
});
