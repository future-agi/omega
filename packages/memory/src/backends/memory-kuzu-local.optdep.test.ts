import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import {
  KuzuLocalMemoryStore,
  kuzuLocalTablePrefix,
  kuzuLocalVectorKey,
  openKuzuLocalDatabase,
  type KuzuLocalDatabaseHandle
} from "./memory-kuzu-local.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the embedded Kuzu driver: the conformance kit against the REAL
 * engine, in-process. **OPTIONAL-DEP KIT-PASS** — never blended with the daemon-proven rows or the
 * (FAKE) rows (see `memory-optional-dependency.ts`).
 *
 * Gated on the package being RESOLVABLE rather than on a daemon answering. `kuzu` is an OPTIONAL
 * peer dependency and is deliberately not installed in this repository, so this suite skips here by
 * default and the skip is visible. To run it, install OUTSIDE the repository — the tree must not
 * gain native blobs:
 *
 *   mkdir -p ~/backends-optdep-out/pkgs && cd ~/backends-optdep-out/pkgs
 *   npm init -y && npm install kuzu@0.11.3
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-kuzu-local.optdep.test.ts
 */

const MODULE_BASE = process.env["OMEGA_TEST_OPTDEP_MODULES"] ?? join(homedir(), "backends-optdep-out", "pkgs");

function resolveOptional(packageName: string): string | undefined {
  try {
    return createRequire(join(MODULE_BASE, "resolver.cjs")).resolve(packageName);
  } catch {
    return undefined;
  }
}

const RESOLVED = resolveOptional("kuzu");
const loadModule = async () => import(pathToFileURL(RESOLVED ?? "").href);

// Kuzu reserves an 8 TiB mmap ADDRESS SPACE by default and vitest's worker refuses it — measured,
// see the `maxDatabaseSize` option's doc comment. 1 GiB is far more than the kit's 15-record corpus
// needs, and passing it explicitly is what the driver exposes the knob for.
const KUZU_LIMITS = { maxDatabaseSize: 1024 * 1024 * 1024 } as const;

const EMBEDDER = createForgeEmbedder(32);
const LEGS = { embedder: EMBEDDER, graph: true, lexical: true } as const;

function freshPath(): string {
  return join(mkdtempSync(join(tmpdir(), "optdep-kuzu-")), "db");
}

describe("Kuzu helpers (no package needed)", () => {
  it("refuses a table prefix that is not an identifier", () => {
    expect(() => kuzuLocalTablePrefix("Omega")).not.toThrow();
    expect(() => kuzuLocalTablePrefix("Omega-Memory")).toThrow(/identifier/);
    expect(() => kuzuLocalTablePrefix("1bad")).toThrow(/identifier/);
  });

  it("builds an INJECTIVE (space, id) key that cannot be forged from either half", () => {
    expect(kuzuLocalVectorKey("a|b", "c")).not.toBe(kuzuLocalVectorKey("a", "b|c"));
    expect(kuzuLocalVectorKey("forge", "x")).toBe("forge|x");
  });
});

describe.skipIf(RESOLVED === undefined)("KuzuLocalMemoryStore conformance (real engine)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const paths = new Map<MemoryStore, string>();
    const databases = new Map<MemoryStore, KuzuLocalDatabaseHandle>();
    const report = await runMemoryStoreConformance(
      {
        name: "kuzu-local-optdep",
        legs: "options",
        create: async (legs, bundle) => {
          const path = freshPath();
          // The store draws its connection from a database handle the test also holds, so the
          // falsifier below can open a SECOND CONNECTION to the SAME database — the embedded
          // analogue of a second `psql` client, and the only one the engine actually honours.
          const database = await openKuzuLocalDatabase(path, { loadModule, ...KUZU_LIMITS });
          const store = await KuzuLocalMemoryStore.open(path, { ...legs, database });
          databases.set(store, database);
          paths.set(store, path);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted `exact` string by 1e-9 through a SECOND
        // Database handle on the same directory, writing Cypher the store never issues — so a green
        // base arm is provably reading what Kuzu STORES, not a shadow this process kept. That a
        // second handle on an open database works here was probed before it was asserted.
        perturbStoredVector: async (store, recordId) => {
          const database = databases.get(store);
          if (database === undefined) {
            return false;
          }
          // Every result is closed as read, then the connection: a `kuzu` result the garbage collector
          // frees after its database can crash the process (see `readAndClose` in the driver).
          const raw = database.connect();
          try {
            const key = kuzuLocalVectorKey(EMBEDDER.id ?? "unknown", recordId);
            const read = await raw.prepare("MATCH (v:OmegaVector {k: $k}) RETURN v.exact AS exact");
            const readResult = await raw.execute(read, { k: key });
            const rows = await readResult.getAll();
            readResult.close?.();
            const exact = rows[0]?.["exact"];
            if (typeof exact !== "string") {
              return false;
            }
            const vector = JSON.parse(exact) as number[];
            vector[0] = (vector[0] ?? 0) + 1e-9;
            const write = await raw.prepare("MATCH (v:OmegaVector {k: $k}) SET v.exact = $exact");
            (await raw.execute(write, { k: key, exact: JSON.stringify(vector) })).close?.();
            return true;
          } finally {
            await raw.close?.();
          }
        },
        // The store leaves the injected database open, so the test that opened it closes it.
        dispose: async (store) => {
          await (store as KuzuLocalMemoryStore).close();
          await databases.get(store)?.close?.();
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

  it("persists records and vectors across a REOPEN, re-embedding nothing", async () => {
    const path = freshPath();
    const first = await KuzuLocalMemoryStore.open(path, { ...LEGS, loadModule, ...KUZU_LIMITS });
    await first.put({ scope: "agent", agentId: "a", content: "the Reykjavik supplier audit", tags: [], importance: 0.7 });
    await first.put({ scope: "agent", agentId: "a", content: "quarterly ledger reconciliation", tags: [], importance: 0.6 });
    expect(await first.indexVectors()).toBe(2);
    await first.close();

    const second = await KuzuLocalMemoryStore.open(path, { ...LEGS, loadModule, ...KUZU_LIMITS });
    expect(await second.indexVectors()).toBe(0);
    const found = await second.search({ text: "Reykjavik audit", scopes: ["agent"], agentId: "a", limit: 5 });
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.record.content).toContain("Reykjavik");
    // The reopened store continues the insertion order rather than restarting it.
    const third = await second.put({ scope: "agent", agentId: "a", content: "cold-chain packaging recall", tags: [], importance: 0.5 });
    expect((await second.list("agent")).map((record) => record.id).indexOf(third.id)).toBe(2);
    await second.close();
  }, 120_000);

  // The regression for a native crash: before the store closed each result as it read it (and the database it
  // opened in its own `close()`), reopening one path under garbage-collection pressure died with SIGSEGV in
  // 5 of 6 runs of 40 cycles (2026-10-06). `gc` is reached through V8's flag so the suite needs no CLI flag.
  it("survives reopening one path over and over while the garbage collector runs", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const path = freshPath();
    for (let cycle = 0; cycle < 25; cycle += 1) {
      const first = await KuzuLocalMemoryStore.open(path, { embedder: null, loadModule, ...KUZU_LIMITS });
      await first.put({ scope: "agent", agentId: "a", content: `cycle ${cycle} first`, tags: [], importance: 0.5 });
      await first.close();
      const second = await KuzuLocalMemoryStore.open(path, { embedder: null, loadModule, ...KUZU_LIMITS });
      gc();
      await new Promise((resolve) => setTimeout(resolve, 2));
      gc();
      await second.put({ scope: "agent", agentId: "a", content: `cycle ${cycle} second`, tags: [], importance: 0.5 });
      expect(await second.list("agent")).toHaveLength(2 * (cycle + 1));
      await second.close();
    }
  }, 120_000);

  it("round-trips a record VERBATIM — key order, a 17-digit float and non-ASCII all intact", async () => {
    const store = await KuzuLocalMemoryStore.open(freshPath(), { embedder: null, lexical: null, loadModule, ...KUZU_LIMITS });
    const record = {
      id: "rec-verbatim",
      scope: "agent" as const,
      agentId: "a",
      content: "café résumé — 0.12345678901234568",
      importance: 0.12345678901234568,
      createdAt: "2026-08-12T00:00:00.000Z",
      updatedAt: "2026-08-12T00:00:00.000Z"
    };
    await store.putExact(record);
    const [back] = await store.list("agent");
    expect(JSON.stringify(back)).toBe(JSON.stringify(record));
    await store.close();
  }, 60_000);

  it("never serves a vector embedded in ANOTHER embedder's space", async () => {
    const path = freshPath();
    const first = await KuzuLocalMemoryStore.open(path, { embedder: createForgeEmbedder(32), lexical: null, loadModule, ...KUZU_LIMITS });
    await first.put({ scope: "agent", agentId: "a", content: "xenolith brecciation", tags: [], importance: 0.5 });
    expect(await first.indexVectors()).toBe(1);
    await first.close();

    const other = createForgeEmbedder(32);
    Object.defineProperty(other, "id", { value: "forge-other-space", configurable: true });
    const second = await KuzuLocalMemoryStore.open(path, { embedder: other, lexical: null, loadModule, ...KUZU_LIMITS });
    expect(await second.indexVectors()).toBe(1);
    await second.close();
  }, 60_000);
});
