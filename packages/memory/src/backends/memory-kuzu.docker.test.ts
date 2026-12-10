import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { KuzuMemoryStore, assertKuzuIdentifier } from "./memory-kuzu.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Kuzu driver: the conformance kit against a REAL daemon.
 *
 * Gated on reachability, not on an env flag someone forgets to set: if nothing answers at
 * `OMEGA_TEST_KUZU_URL` (default `http://127.0.0.1:58100`, chosen to clear the 58000 this program
 * already documents as Chroma's) the suite is SKIPPED — visibly, in the
 * reporter, as skipped — never green. A fake-passing Docker test is how "the daemon was down"
 * becomes "the backend conforms" in a report.
 *
 * The probe asserts KUZU's identity, not merely that something answered the port: `GET /` must
 * report a `version` and `mode`. That is the `valkey_version` lesson — a different server holding
 * the port must not be able to fill this cell.
 *
 *   docker run -d --name omega-mk-kuzu -p 58100:8000 -e KUZU_DIR=/database kuzudb/api-server:0.11.2
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-kuzu.docker.test.ts
 *
 * Tables are uniquely prefixed per store and dropped in `dispose`, so a green run leaves the daemon
 * as it found it.
 */

const KUZU_URL = process.env.OMEGA_TEST_KUZU_URL ?? "http://127.0.0.1:58100";

async function state(): Promise<{ version?: unknown; mode?: unknown } | undefined> {
  try {
    const response = await fetch(`${KUZU_URL}/`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) {
      return undefined;
    }
    return (await response.json()) as { version?: unknown; mode?: unknown };
  } catch {
    return undefined;
  }
}
const identity = await state();
const live = typeof identity?.version === "string" && typeof identity?.mode === "string";

const EMBEDDER = createForgeEmbedder(32);

/** One out-of-band Cypher call — deliberately NOT through the store, so the stored-vector falsifier
 * proves the score came from the database rather than from a shadow this process kept. */
async function cypher(query: string, params?: Record<string, unknown>): Promise<{ rows: Record<string, unknown>[] }> {
  const response = await fetch(`${KUZU_URL}/cypher`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(params === undefined ? { query } : { query, params })
  });
  const body = (await response.json()) as { rows?: Record<string, unknown>[] };
  return { rows: body.rows ?? [] };
}

describe.skipIf(!live)("KuzuMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "kuzu",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conf_${process.pid}_${Date.now()}_${counter}`;
          const store = await KuzuMemoryStore.open({ ...legs, tablePrefix: prefix, kuzu: { url: KUZU_URL } });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const got = await cypher(`MATCH (n:${prefix}_vectors {id: $id}) RETURN n.exact AS exact`, { id: recordId });
          const exact = got.rows[0]?.exact;
          if (typeof exact !== "string") {
            return false;
          }
          const vector = JSON.parse(exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          await cypher(`MATCH (n:${prefix}_vectors {id: $id}) SET n.exact = $exact`, {
            id: recordId,
            exact: JSON.stringify(vector)
          });
          return true;
        },
        dispose: async (store) => {
          await (store as KuzuMemoryStore).dropTables();
          await (store as KuzuMemoryStore).close();
        }
      },
      { embedder: EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    const base = report.arms.find((arm) => arm.arm === "base");
    expect(base?.identical).toBe(true);
    for (const falsifier of ["F-seed-perturb", "F-embed-perturb-1e-9", "F-stored-perturb"]) {
      const arm = report.arms.find((candidate) => candidate.arm === falsifier);
      expect(arm?.identical, `${falsifier} must go red`).toBe(false);
    }
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 180_000);

  it("vectors survive a reopen: a second store on the same tables re-embeds nothing", async () => {
    const prefix = `conf_reopen_${process.pid}_${Date.now()}`;
    const open = () => KuzuMemoryStore.open({ embedder: EMBEDDER, graph: true, lexical: true, tablePrefix: prefix, kuzu: { url: KUZU_URL } });
    const first = await open();
    try {
      await first.put({ scope: "agent", agentId: "reopen", content: "durable vector proof", tags: [], importance: 0.5 });
      expect(await first.indexVectors()).toBe(1);
      const second = await open();
      expect(await second.indexVectors()).toBe(0);
      const query = { text: "durable vector proof", scopes: ["agent" as const], agentId: "reopen", limit: 5 };
      expect(JSON.stringify(await second.search(query))).toBe(JSON.stringify(await first.search(query)));
    } finally {
      await first.dropTables();
      await first.close();
    }
  }, 90_000);

  /**
   * The defect this driver is built around, asserted so a future kuzu release that FIXES it shows up
   * here as a change rather than as folklore: binding an EMPTY list to a prepared statement wedges
   * `kuzudb/api-server:0.11.2` permanently. The driver must therefore never emit one, which is what
   * this asserts — an empty admitted set DECLINES (returns `undefined`) instead of querying.
   *
   * Asserted through the driver, not by actually sending `[]`: sending it would hang the daemon for
   * every suite that follows, which is precisely the point.
   */
  it("declines an empty admitted set rather than emitting the empty-list parameter that hangs the server", async () => {
    const prefix = `conf_empty_${process.pid}_${Date.now()}`;
    const store = await KuzuMemoryStore.open({ embedder: EMBEDDER, tablePrefix: prefix, kuzu: { url: KUZU_URL } });
    try {
      const response = await store.vectorSearch({ text: "anything", recordIds: [], scopes: ["agent"] });
      expect(response).toBeUndefined();
      // The daemon is still answering — i.e. the decline really did happen before any query.
      expect(typeof (await state())?.version).toBe("string");
    } finally {
      await store.dropTables();
      await store.close();
    }
  }, 60_000);
});

describe("KuzuMemoryStore identifier guard (no daemon)", () => {
  it("refuses a table prefix that is not a bare identifier, because it reaches Cypher by interpolation", () => {
    expect(() => assertKuzuIdentifier("omega_memory")).not.toThrow();
    for (const hostile of ["a-b", "a b", 'a" DROP TABLE x', "1abc", ""]) {
      expect(() => assertKuzuIdentifier(hostile), hostile).toThrow(/bare identifier|must match/);
    }
  });
});

describe.skipIf(live)("KuzuMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing kuzu-shaped answered ${KUZU_URL} — start one with: docker run -d -p 58100:8000 kuzudb/api-server:0.11.2`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
