import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { MilvusMemoryStore } from "./memory-milvus.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Milvus driver: the conformance kit against a REAL daemon.
 *
 * Gated on reachability, not on an env flag someone forgets to set: if nothing answers at
 * `OMEGA_TEST_MILVUS_URL` (default `http://127.0.0.1:59530`) the suite is SKIPPED — visibly, in the
 * reporter, as skipped — never green.
 *
 * The probe asserts MILVUS's identity rather than merely that something answered the port: the
 * RESTful v2 `collections/list` endpoint must return the `{code: 0, data: [...]}` envelope. A
 * different server holding the port must not be able to fill this cell.
 *
 *   docker run -d --name omega-mk-milvus --security-opt seccomp:unconfined \
 *     -e ETCD_USE_EMBED=true -e ETCD_DATA_DIR=/var/lib/milvus/etcd \
 *     -e ETCD_CONFIG_PATH=/milvus/configs/embedEtcd.yaml -e COMMON_STORAGETYPE=local \
 *     -v $PWD/embedEtcd.yaml:/milvus/configs/embedEtcd.yaml -v $PWD/user.yaml:/milvus/configs/user.yaml \
 *     -p 59530:19530 -p 59091:9091 milvusdb/milvus:v2.5.14 milvus run standalone
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-milvus.docker.test.ts
 *
 * Collections are uniquely prefixed per store and dropped in `dispose`, so a green run leaves the
 * daemon as it found it. The timeouts are deliberately generous: Milvus is documented-slow to become
 * queryable (create, then index, then an ASYNCHRONOUS load), and this program has already recorded
 * that "skipped can mean SLOW".
 */

const MILVUS_URL = process.env.OMEGA_TEST_MILVUS_URL ?? "http://127.0.0.1:59530";

async function rest(path: string, body: unknown): Promise<{ code?: unknown; data?: unknown } | undefined> {
  try {
    const response = await fetch(`${MILVUS_URL}/v2/vectordb${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      return undefined;
    }
    return (await response.json()) as { code?: unknown; data?: unknown };
  } catch {
    return undefined;
  }
}
const listed = await rest("/collections/list", {});
const live = listed?.code === 0 && Array.isArray(listed?.data);

const EMBEDDER = createForgeEmbedder(32);

describe.skipIf(!live)("MilvusMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "milvus",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conf_${process.pid}_${Date.now()}_${counter}`;
          const store = await MilvusMemoryStore.open({ ...legs, collectionPrefix: prefix, milvus: { url: MILVUS_URL } });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted vector by 1e-9 FROM OUTSIDE the store, so a
        // green base arm is provably reading what Milvus stores rather than a process-side shadow.
        // Milvus has no partial update, so the row is read, modified and upserted whole.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const got = await rest("/entities/query", {
            collectionName: `${prefix}_vectors`,
            filter: `id in ["${recordId}"]`,
            outputFields: ["id", "embedder_id", "seq", "exact"],
            limit: 1,
            consistencyLevel: "Strong"
          });
          const row = Array.isArray(got?.data) ? (got.data[0] as Record<string, unknown> | undefined) : undefined;
          if (row === undefined || typeof row.exact !== "string") {
            return false;
          }
          const vector = JSON.parse(row.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          const written = await rest("/entities/upsert", {
            collectionName: `${prefix}_vectors`,
            data: [{ ...row, exact: JSON.stringify(vector), vector: [1, 0] }]
          });
          return written?.code === 0;
        },
        dispose: async (store) => {
          await (store as MilvusMemoryStore).dropCollections();
          await (store as MilvusMemoryStore).close();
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
  }, 600_000);

  it("vectors survive a reopen: a second store on the same collections re-embeds nothing", async () => {
    const prefix = `conf_reopen_${process.pid}_${Date.now()}`;
    const open = () =>
      MilvusMemoryStore.open({ embedder: EMBEDDER, graph: true, lexical: true, collectionPrefix: prefix, milvus: { url: MILVUS_URL } });
    const first = await open();
    try {
      await first.put({ scope: "agent", agentId: "reopen", content: "durable vector proof", tags: [], importance: 0.5 });
      expect(await first.indexVectors()).toBe(1);
      const second = await open();
      expect(await second.indexVectors()).toBe(0);
      const query = { text: "durable vector proof", scopes: ["agent" as const], agentId: "reopen", limit: 5 };
      expect(JSON.stringify(await second.search(query))).toBe(JSON.stringify(await first.search(query)));
    } finally {
      await first.dropCollections();
      await first.close();
    }
  }, 300_000);

  /**
   * The `seq`-window scan exists because Milvus caps `offset + limit` at 16384 AND promises no
   * ordering, which makes offset paging unsound rather than merely bounded. This asserts the store
   * reads back MORE rows than a single Milvus page could carry if the driver had paged naively —
   * kept modest so it stays a test rather than a benchmark.
   */
  it("reads back every record through the seq-window scan, not one Milvus page", async () => {
    const prefix = `conf_scan_${process.pid}_${Date.now()}`;
    const store = await MilvusMemoryStore.open({ embedder: null, lexical: null, collectionPrefix: prefix, milvus: { url: MILVUS_URL } });
    try {
      const total = 250;
      for (let i = 0; i < total; i += 1) {
        await store.put({ scope: "agent", agentId: "scan", content: `scan record ${i}`, tags: [], importance: 0.5 });
      }
      const listed = await store.list();
      expect(listed).toHaveLength(total);
      // Insertion order survives the scan: the scorer's tie-breaking observes it.
      expect(listed.map((record) => record.content)).toEqual(
        Array.from({ length: total }, (_, i) => `scan record ${i}`)
      );
    } finally {
      await store.dropCollections();
      await store.close();
    }
  }, 600_000);
});

describe.skipIf(live)("MilvusMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing milvus-shaped answered ${MILVUS_URL} — see the header for the standalone-embed run command`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
