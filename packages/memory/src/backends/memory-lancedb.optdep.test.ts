import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import {
  LanceDbMemoryStore,
  lanceDbQuoteLiteral,
  lanceDbTablePrefix,
  lanceDbVectorKey,
  openLanceDbConnection,
  type LanceDbConnection
} from "./memory-lancedb.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the LanceDB driver: the conformance kit against the REAL engine,
 * in-process. This is what **OPTIONAL-DEP KIT-PASS** means and it is never blended with the
 * daemon-proven rows or the (FAKE) rows — see `memory-optional-dependency.ts` for the three classes.
 *
 * Gated on the package being RESOLVABLE rather than on a daemon answering, which is the same
 * discipline for the same reason: a skipped suite is an honest report, a fake-passing one counts a
 * backend nobody measured. `@lancedb/lancedb` is an OPTIONAL peer dependency and is deliberately not
 * installed in this repository, so this suite skips here by default and the skip is visible.
 *
 * To run it, install the package anywhere OUTSIDE the repository and point the suite at it — the
 * tree must not gain native blobs:
 *
 *   mkdir -p ~/backends-optdep-out/pkgs && cd ~/backends-optdep-out/pkgs
 *   npm init -y && npm install @lancedb/lancedb@0.37.1
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-lancedb.optdep.test.ts
 *
 * `OMEGA_TEST_OPTDEP_MODULES` overrides that location. The loader below is the driver's OWN
 * `loadModule` seam, which is the same injectable-transport seam every other driver in this program
 * exposes; the REAL `import("@lancedb/lancedb")` path is measured separately, in
 * `memory-optional-dependency.test.ts`, by the absent-package cases.
 */

const MODULE_BASE = process.env["OMEGA_TEST_OPTDEP_MODULES"] ?? join(homedir(), "backends-optdep-out", "pkgs");

function resolveOptional(packageName: string): string | undefined {
  try {
    return createRequire(join(MODULE_BASE, "resolver.cjs")).resolve(packageName);
  } catch {
    return undefined;
  }
}

const RESOLVED = resolveOptional("@lancedb/lancedb");
const loadModule = async () => import(pathToFileURL(RESOLVED ?? "").href);

const EMBEDDER = createForgeEmbedder(32);
const LEGS = { embedder: EMBEDDER, graph: true, lexical: true } as const;

function freshUri(): string {
  return mkdtempSync(join(tmpdir(), "optdep-lance-"));
}

describe("LanceDB helpers (no package needed)", () => {
  it("refuses a table prefix that is not an identifier", () => {
    expect(() => lanceDbTablePrefix("omega_memory")).not.toThrow();
    expect(() => lanceDbTablePrefix("omega-memory")).toThrow(/identifier/);
    expect(() => lanceDbTablePrefix("1bad")).toThrow(/identifier/);
  });

  it("doubles a single quote in a filter literal and REFUSES a NUL byte", () => {
    expect(lanceDbQuoteLiteral("plain")).toBe("'plain'");
    expect(lanceDbQuoteLiteral("O'Brien")).toBe("'O''Brien'");
    expect(() => lanceDbQuoteLiteral("bad\u0000id")).toThrow(/NUL/);
  });

  it("builds an INJECTIVE (space, id) key that cannot be forged from either half", () => {
    // The separator survives in neither half, so `a|b` + `c` and `a` + `b|c` cannot collide.
    expect(lanceDbVectorKey("a|b", "c")).not.toBe(lanceDbVectorKey("a", "b|c"));
    expect(lanceDbVectorKey("forge", "x")).toBe("forge|x");
  });
});

describe.skipIf(RESOLVED === undefined)("LanceDbMemoryStore conformance (real engine)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const uris = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "lancedb-optdep",
        legs: "options",
        create: async (legs, bundle) => {
          const uri = freshUri();
          const store = await LanceDbMemoryStore.open(uri, { ...legs, loadModule });
          uris.set(store, uri);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted `exact` string by 1e-9 through a SECOND
        // connection opened here — raw engine calls the store never issues — so a green base arm is
        // provably reading what Lance STORES rather than a shadow this process kept.
        perturbStoredVector: async (store, recordId) => {
          const uri = uris.get(store);
          if (uri === undefined) {
            return false;
          }
          const raw: LanceDbConnection = await openLanceDbConnection(uri, { loadModule });
          const table = await raw.openTable("omega_memory_vectors");
          const key = lanceDbVectorKey(EMBEDDER.id ?? "unknown", recordId);
          const rows = await table.query().where(`key = ${lanceDbQuoteLiteral(key)}`).toArray();
          const row = rows[0];
          if (row === undefined || typeof row["exact"] !== "string") {
            return false;
          }
          const vector = JSON.parse(row["exact"]) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          await table
            .mergeInsert("key")
            .whenMatchedUpdateAll()
            .whenNotMatchedInsertAll()
            .execute([{ key, space: row["space"], id: row["id"], exact: JSON.stringify(vector) }]);
          raw.close?.();
          return true;
        },
        dispose: async (store) => {
          await (store as LanceDbMemoryStore).close();
        }
      },
      LEGS
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.legsMode).toBe("full");
    // Every arm red that must be red, including the stored-vector arm — 6 in total for a store that
    // persists vectors, which is what distinguishes this from a store the kit can only base-test.
    expect(report.arms.filter((arm) => arm.ok).length).toBe(report.arms.length);
    expect(report.arms.some((arm) => arm.arm === "F-stored-perturb" && arm.ok)).toBe(true);
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 180_000);

  it("persists records and vectors across a REOPEN, re-embedding nothing", async () => {
    const uri = freshUri();
    const first = await LanceDbMemoryStore.open(uri, { ...LEGS, loadModule });
    await first.put({ scope: "agent", agentId: "a", content: "the Reykjavik supplier audit", tags: [], importance: 0.7 });
    await first.put({ scope: "agent", agentId: "a", content: "quarterly ledger reconciliation", tags: [], importance: 0.6 });
    expect(await first.indexVectors()).toBe(2);
    await first.close();

    const second = await LanceDbMemoryStore.open(uri, { ...LEGS, loadModule });
    // Zero re-embeds is the claim: the vectors came back from Lance, not from this process.
    expect(await second.indexVectors()).toBe(0);
    const found = await second.search({ text: "Reykjavik audit", scopes: ["agent"], agentId: "a", limit: 5 });
    expect(found.length).toBeGreaterThan(0);
    expect(found[0]?.record.content).toContain("Reykjavik");
    // And the reopened store continues the insertion order rather than restarting it.
    const third = await second.put({ scope: "agent", agentId: "a", content: "cold-chain packaging recall", tags: [], importance: 0.5 });
    expect((await second.list("agent")).map((record) => record.id).indexOf(third.id)).toBe(2);
    await second.close();
  }, 120_000);

  it("round-trips a record VERBATIM — key order, a 17-digit float and non-ASCII all intact", async () => {
    const store = await LanceDbMemoryStore.open(freshUri(), { embedder: null, lexical: null, loadModule });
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
    // The BYTE bar, which is the whole claim: not "equal" but "the same bytes".
    expect(JSON.stringify(back)).toBe(JSON.stringify(record));
    await store.close();
  }, 60_000);

  it("never serves a vector embedded in ANOTHER embedder's space", async () => {
    const uri = freshUri();
    const first = await LanceDbMemoryStore.open(uri, { embedder: createForgeEmbedder(32), lexical: null, loadModule });
    await first.put({ scope: "agent", agentId: "a", content: "xenolith brecciation", tags: [], importance: 0.5 });
    expect(await first.indexVectors()).toBe(1);
    await first.close();

    // A DIFFERENT embedder id ⇒ a different space ⇒ the stored vector is invisible and must be
    // re-embedded, never reused. This is the stale-vector guard the `space` column exists for.
    const other = createForgeEmbedder(32);
    Object.defineProperty(other, "id", { value: "forge-other-space", configurable: true });
    const second = await LanceDbMemoryStore.open(uri, { embedder: other, lexical: null, loadModule });
    expect(await second.indexVectors()).toBe(1);
    await second.close();
  }, 60_000);
});
