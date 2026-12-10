import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemorySnapshotBundleStore,
  type MemorySnapshotBundle,
  type MemoryStore,
  type MemoryStoreEmbeddingOptions
} from "@omega/memory/stores";
import { SqliteMemoryStore } from "./sqlite.js";
import {
  runMemoryStoreConformance,
  seedMemoryStoreExact,
  type MemoryStoreConformanceReport,
  type MemoryStoreConformanceSubject
} from "@omega/memory/conformance";
import { createForgeEmbedder } from "./runtime-tool-forge.js";
import type { MemoryQuery, MemoryRecord, MemorySearchResult } from "./types.js";

/**
 * THE KIT, PROVED AGAINST EVERY IN-PROCESS STORE — and against a store built to fail.
 *
 * Two claims are on trial here, and the second is the one this program keeps paying for:
 *
 *  1. The four shipped in-process stores land on their honest verdicts: `InMemoryMemoryStore` and
 *     `FileMemoryStore` meet the FULL bar (all four legs, byte-identical); `SqliteMemoryStore` and
 *     `MemorySnapshotBundleStore` expose no way to accept the legs, so their verdict is
 *     `PASS-BASE-ONLY` — a stated limitation, never a fake pass.
 *  2. The kit CAN go red. Every falsification arm is asserted to have fired, and a deliberately
 *     leaky store — one that skips admission — is shown to FAIL with the canary still firing. A
 *     conformance kit that cannot fail would be the arity-one memo shim wearing a test's clothes.
 *
 * `PgVectorMemoryStore`, `QdrantMemoryStore` and `ChromaMemoryStore` run the SAME kit against real
 * servers in their `.docker.test.ts` files, which skip honestly when no daemon is reachable.
 */

const temporaries: string[] = [];
afterAll(() => {
  for (const dir of temporaries) {
    rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-store-conformance-"));
  temporaries.push(dir);
  return dir;
}

const EMBEDDER = createForgeEmbedder(32);
const LEGS = { embedder: EMBEDDER, graph: true as const, lexical: true as const };

function armByName(report: MemoryStoreConformanceReport, name: string) {
  const arm = report.arms.find((candidate) => candidate.arm === name);
  expect(arm, `arm ${name} must exist`).toBeDefined();
  return arm!;
}

describe("conformance kit — the full bar, met by the stores that accept the legs", () => {
  it("InMemoryMemoryStore passes: a second instance of the reference is indistinguishable from it", async () => {
    const report = await runMemoryStoreConformance(
      {
        name: "in-memory",
        legs: "options",
        create: async (legs, bundle) => {
          const store = new InMemoryMemoryStore(legs);
          await seedMemoryStoreExact(store, bundle);
          return store;
        }
      },
      LEGS
    );
    expect(report.verdict).toBe("PASS");
    expect(report.legsMode).toBe("full");
    // The equivalence is a measurement, not a tautology: every falsifier went red.
    expect(armByName(report, "base").identical).toBe(true);
    expect(armByName(report, "F-seed-perturb").identical).toBe(false);
    expect(armByName(report, "F-embed-perturb-1e-9").identical).toBe(false);
    // The instrument check: this corpus makes every leg matter, so a dropped leg cannot hide.
    expect(armByName(report, "legs-alive-embedding").identical).toBe(false);
    expect(armByName(report, "legs-alive-graph").identical).toBe(false);
    expect(armByName(report, "legs-alive-lexical").identical).toBe(false);
    // The per-query switches are measured too: the gist leg and answer-time selection each move the
    // reference, and the subject matches it with each switched on.
    expect(armByName(report, "legs-alive-gist").identical).toBe(false);
    expect(armByName(report, "legs-alive-selector").identical).toBe(false);
    expect(armByName(report, "gist").identical).toBe(true);
    expect(armByName(report, "selector").identical).toBe(true);
    // Tenancy: REAL clean, CANARY fired, CLAMP consulted and held.
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
    expect(clamp?.foreignIdsOffered ?? 0).toBeGreaterThan(0);
  });

  it("FileMemoryStore passes the full bar", { timeout: 60_000 }, async () => {
    let counter = 0;
    const report = await runMemoryStoreConformance(
      {
        name: "file",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const store = new FileMemoryStore(join(tempDir(), `memory-${counter}.json`), legs);
          await seedMemoryStoreExact(store, bundle);
          return store;
        }
      },
      LEGS
    );
    expect(report.verdict).toBe("PASS");
    expect(report.arms.every((arm) => arm.ok)).toBe(true);
  });
});

describe("conformance kit — stores with no leg surface get the stated, weaker verdict", () => {
  it("SqliteMemoryStore is PASS-BASE-ONLY since the verbatim-record repair — the kit's first real catch, then its first repair", { timeout: 60_000 }, async () => {
    // HISTORY, kept because the catch paid for the kit: first observed 2026-08-07 on this kit's
    // first run against the shipped stores, the ranking law agreed to the last digit but
    // `memoryFromRow` rebuilt each record from COLUMNS, so the record came back with `id` first
    // where the reference preserves the caller's key order. Semantically equal, textually
    // different — the same class as pgvector's `jsonb` trap. The row stayed FAIL until the store
    // persisted records verbatim; the repair (2026-08-07, later the same day) stores the record as
    // one `record_json` string and returns THAT, with the columns kept for indexing and legacy
    // rows falling back to the column path. This test now asserts the repaired truth: byte-identical
    // on the base legs, still `legs: "none"` — PASS-BASE-ONLY, a stated limitation, never a fake PASS.
    let counter = 0;
    const report = await runMemoryStoreConformance(
      {
        name: "sqlite",
        legs: "none",
        create: async (_legs, bundle) => {
          counter += 1;
          const store = await SqliteMemoryStore.open(join(tempDir(), `memory-${counter}.db`));
          await seedMemoryStoreExact(store, bundle);
          return store;
        }
      },
      LEGS
    );
    expect(report.verdict).toBe("PASS-BASE-ONLY");
    expect(report.legsMode).toBe("base-only");
    const base = armByName(report, "base");
    expect(base.identical).toBe(true);
    expect(base.scoresIdentical).toBe(true);
    // The rest of the bar holds: the falsifier fires, tenancy is clean, the canary sees.
    expect(armByName(report, "F-seed-perturb").identical).toBe(false);
    expect(report.arms.find((arm) => arm.arm === "F-embed-perturb-1e-9")).toBeUndefined();
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    // No vector path exists with the legs off, so there is no CLAMP world to pass — stated by absence.
    expect(report.worlds.find((world) => world.world === "CLAMP")).toBeUndefined();
  });

  it("MemorySnapshotBundleStore (read-only) is PASS-BASE-ONLY, seeded at construction", async () => {
    const report = await runMemoryStoreConformance(
      {
        name: "snapshot-bundle",
        legs: "none",
        create: (_legs, bundle) => new MemorySnapshotBundleStore(bundle)
      },
      LEGS
    );
    expect(report.verdict).toBe("PASS-BASE-ONLY");
    expect(armByName(report, "base").identical).toBe(true);
    expect(armByName(report, "F-seed-perturb").identical).toBe(false);
    expect(report.canaryFired).toBe(true);
  });
});

describe("conformance kit — the kit itself can fail, which is what makes its passes evidence", () => {
  /** A store that trusts its caller: search returns EVERYTHING, unadmitted. The exact defect
   * §11.5.4 calls "the one line that must not be creative". */
  class LeakyStore implements MemoryStore {
    private readonly rows: MemoryRecord[] = [];
    async put(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
      const saved = { ...record, id: `leak_${this.rows.length}`, createdAt: "1970-01-01T00:00:00.000Z", updatedAt: "1970-01-01T00:00:00.000Z" } as MemoryRecord;
      this.rows.push(saved);
      return saved;
    }
    async putExact(record: MemoryRecord): Promise<MemoryRecord> {
      this.rows.push(record);
      return record;
    }
    async search(_query: MemoryQuery): Promise<MemorySearchResult[]> {
      return this.rows.map((record) => ({ record, score: 1, reason: "leak" }));
    }
    async list(): Promise<MemoryRecord[]> {
      return [...this.rows];
    }
    async delete(id: string): Promise<boolean> {
      const index = this.rows.findIndex((row) => row.id === id);
      if (index === -1) return false;
      this.rows.splice(index, 1);
      return true;
    }
  }
  async function emptyBundleWith(records: readonly MemoryRecord[]): Promise<MemorySnapshotBundle> {
    const scratch = new InMemoryMemoryStore({ embedder: null, lexical: null });
    const bundle = await scratch.exportSnapshot();
    return { ...bundle, records: [...records] };
  }

  it("a store that skips admission FAILS, with the leak named and the canary still firing", async () => {
    const subject: MemoryStoreConformanceSubject = {
      name: "leaky",
      legs: "none",
      create: async (_legs, bundle) => {
        const store = new LeakyStore();
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    };
    const report = await runMemoryStoreConformance(subject, LEGS);
    expect(report.verdict).toBe("FAIL");
    expect(report.reasons.some((reason) => reason.includes("REAL leaked"))).toBe(true);
    // The canary fires HERE TOO — a leaky store surfaces the mis-bound records like any other —
    // so the FAIL is attributable to the leak, not to a blind sweep.
    expect(report.canaryFired).toBe(true);
  });

  it("a subject that cannot be seeded exactly is an error, not a downgraded comparison", async () => {
    const bare: MemoryStore = {
      put: async (record) => ({ ...record, id: "x", createdAt: "now", updatedAt: "now" }) as MemoryRecord,
      search: async () => [],
      list: async () => [],
      delete: async () => false
    };
    await expect(
      seedMemoryStoreExact(bare, await emptyBundleWith([]))
    ).rejects.toThrow(/putExact nor restoreSnapshot/);
  });

  it("a legs-capable store that silently DROPS a leg fails the base arm", async () => {
    // The SqliteMemoryStore defect, replayed against the kit: claim the options surface, ignore it.
    const subject: MemoryStoreConformanceSubject = {
      name: "leg-dropper",
      legs: "options",
      create: async (_legs, bundle) => {
        const store = new InMemoryMemoryStore({ embedder: null, lexical: null });
        await seedMemoryStoreExact(store, bundle);
        return store;
      }
    };
    const report = await runMemoryStoreConformance(subject, LEGS);
    expect(report.verdict).toBe("FAIL");
    expect(armByName(report, "base").identical).toBe(false);
  });

  it("a store that takes the legs but drops the selector fails the selector arm alone", async () => {
    // The backend stores' old defect: every leg wired except answer-time selection.
    const report = await runMemoryStoreConformance(
      {
        name: "selector-dropper",
        legs: "options",
        create: async (legs, bundle) => {
          const store = new InMemoryMemoryStore({ ...legs, selector: null });
          await seedMemoryStoreExact(store, bundle);
          return store;
        }
      },
      LEGS
    );
    expect(report.verdict).toBe("FAIL");
    expect(armByName(report, "base").identical).toBe(true);
    expect(armByName(report, "gist").identical).toBe(true);
    expect(armByName(report, "selector").identical).toBe(false);
  });

  it("a store that ignores retrieval.gistRescue fails the gist arm alone", async () => {
    const report = await runMemoryStoreConformance(
      {
        name: "gist-dropper",
        legs: "options",
        create: async (legs, bundle) => {
          const store = new InMemoryMemoryStore(legs);
          await seedMemoryStoreExact(store, bundle);
          return {
            put: (input) => store.put(input),
            list: (scope, options) => store.list(scope, options),
            delete: (id, options) => store.delete(id, options),
            search: (query: MemoryQuery) =>
              store.search({ ...query, retrieval: { ...query.retrieval, gistRescue: false } })
          } satisfies MemoryStore;
        }
      },
      LEGS
    );
    expect(report.verdict).toBe("FAIL");
    expect(armByName(report, "base").identical).toBe(true);
    expect(armByName(report, "gist").identical).toBe(false);
    expect(armByName(report, "selector").identical).toBe(true);
    expect(report.reasons).toEqual(["arm gist expected identical and observed different"]);
  });
});

describe("conformance kit — seeding helper", () => {
  it("prefers putExact and preserves identity byte-for-byte", async () => {
    const seen: MemoryRecord[] = [];
    const store = {
      put: async () => {
        throw new Error("put must not be called when putExact exists");
      },
      putExact: async (record: MemoryRecord) => {
        seen.push(record);
        return record;
      },
      search: async () => [],
      list: async () => seen,
      delete: async () => false
    } as unknown as MemoryStore;
    const scratch = new InMemoryMemoryStore({ embedder: null, lexical: null });
    await scratch.put({ scope: "agent", agentId: "a", content: "hello", tags: [], importance: 0.5 });
    const bundle = await scratch.exportSnapshot();
    await seedMemoryStoreExact(store, bundle);
    expect(JSON.stringify(seen)).toBe(JSON.stringify(bundle.records));
  });
});

/** The options type the adapters above close over — named so the file typechecks the same contract
 * a third-party adapter would. */
const _contract: MemoryStoreEmbeddingOptions = LEGS;
void _contract;
