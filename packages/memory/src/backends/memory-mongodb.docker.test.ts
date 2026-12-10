import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { MongoDbMemoryStore } from "./memory-mongodb.js";
import { createMongoWireClient, type MongoCommandClient } from "./memory-mongodb-client.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { BsonDocument } from "./memory-mongodb-bson.js";

/**
 * THE EQUIVALENCE EVIDENCE for the MongoDB driver: the conformance kit against a REAL daemon.
 * Reachability-gated exactly as the pgvector/Qdrant/Chroma/Redis twins are, and for the same
 * reason — a skipped suite is an honest report, a fake-passing one counts a backend nobody
 * measured.
 *
 *   docker run -d --name omega-integrations-mongo -p 57017:27017 \
 *     -e MONGO_INITDB_ROOT_USERNAME=omega -e MONGO_INITDB_ROOT_PASSWORD=omega-conformance mongo:8
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-mongodb.docker.test.ts
 *
 * The daemon is AUTH-ENABLED on purpose: every store this file opens reaches mongod through the
 * hand-rolled OP_MSG client's SCRAM-SHA-256 handshake, so the auth path is part of the measured
 * bar rather than a code path only a fake ever exercised (the live-smoke lesson: the selector
 * shipped inert with every test green). Collections are uniquely prefixed per store and dropped
 * in `dispose`. Plain mongod — no Atlas, no search indexes — which is the driver's whole claim:
 * the ranking law is in-process and the backend's job is exact storage.
 */

const MONGO_HOST = process.env.OMEGA_TEST_MONGO_HOST ?? "127.0.0.1";
const MONGO_PORT = Number(process.env.OMEGA_TEST_MONGO_PORT ?? "57017");
const MONGO_USERNAME = process.env.OMEGA_TEST_MONGO_USERNAME ?? "omega";
const MONGO_PASSWORD = process.env.OMEGA_TEST_MONGO_PASSWORD ?? "omega-conformance";
const DATABASE = "omega_conformance";

function rawClient(): MongoCommandClient {
  return createMongoWireClient({ host: MONGO_HOST, port: MONGO_PORT, username: MONGO_USERNAME, password: MONGO_PASSWORD });
}

async function reachable(): Promise<boolean> {
  const probe = rawClient();
  try {
    // 15s, not the Redis twin's 1.5s, and the number is a measurement, not a guess: on this
    // program's macOS + Docker Desktop hosts the FIRST TCP connection a process opens through
    // docker-proxy took 8.1s while the second took 165ms and the third 66ms (measured 2026-08-08,
    // three sequential probes, one process). A 5s window made this suite skip a daemon that was
    // provably up — slow is not absent, and a reachability probe that cannot tell them apart
    // reports absence it never measured.
    const pong = await Promise.race([
      probe.command("admin", { ping: 1 }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 15_000))
    ]);
    return pong.ok === 1;
  } catch {
    return false;
  } finally {
    await probe.close?.();
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

/** Drop both collections under a prefix — raw client, so `dispose` cannot depend on the driver. */
async function dropPrefix(prefix: string): Promise<void> {
  const raw = rawClient();
  try {
    for (const suffix of ["records", "vectors"]) {
      await raw.command(DATABASE, { drop: `${prefix}_${suffix}` }).catch(() => undefined); // ns-not-found is fine
    }
  } finally {
    await raw.close?.();
  }
}

describe.skipIf(!live)("MongoDbMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "mongodb",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await MongoDbMemoryStore.open({
            ...legs,
            database: DATABASE,
            collectionPrefix: prefix,
            mongo: { host: MONGO_HOST, port: MONGO_PORT, username: MONGO_USERNAME, password: MONGO_PASSWORD }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact vector by 1e-9 FROM OUTSIDE the
        // store (a second raw wire connection), so a green base arm is provably reading what
        // MongoDB stores, not a shadow the process kept.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const raw = rawClient();
          try {
            const found = await raw.command(DATABASE, {
              find: `${prefix}_vectors`,
              filter: { space: EMBEDDER.id, rid: recordId },
              batchSize: 1
            });
            const row = ((found.cursor as BsonDocument | undefined)?.firstBatch as BsonDocument[] | undefined)?.[0];
            if (row === undefined || typeof row.vector !== "string") {
              return false;
            }
            const vector = JSON.parse(row.vector) as number[];
            vector[0] = (vector[0] ?? 0) + 1e-9;
            await raw.command(DATABASE, {
              update: `${prefix}_vectors`,
              updates: [{ q: { space: EMBEDDER.id, rid: recordId }, u: { $set: { vector: JSON.stringify(vector) } } }]
            });
            return true;
          } finally {
            await raw.close?.();
          }
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          await (store as MongoDbMemoryStore).close();
          if (prefix !== undefined) {
            await dropPrefix(prefix);
          }
        }
      },
      { embedder: EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.arms.find((arm) => arm.arm === "base")?.identical).toBe(true);
    for (const falsifier of ["F-seed-perturb", "F-embed-perturb-1e-9", "F-stored-perturb"]) {
      const arm = report.arms.find((candidate) => candidate.arm === falsifier);
      expect(arm?.identical, `${falsifier} must go red`).toBe(false);
    }
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 120_000);

  it("vectors survive a restart: a second store on the same prefix re-embeds nothing", async () => {
    const prefix = `conformance_restart_${process.pid}_${Date.now()}`;
    const open = () =>
      MongoDbMemoryStore.open({
        embedder: EMBEDDER,
        graph: true,
        lexical: true,
        database: DATABASE,
        collectionPrefix: prefix,
        mongo: { host: MONGO_HOST, port: MONGO_PORT, username: MONGO_USERNAME, password: MONGO_PASSWORD }
      });
    const first = await open();
    try {
      await first.put({ scope: "agent", agentId: "restart", content: "durable vector proof", tags: [], importance: 0.5 });
      expect(await first.indexVectors()).toBe(1);
      const second = await open();
      try {
        expect(await second.indexVectors()).toBe(0);
        const query = { text: "durable vector proof", scopes: ["agent" as const], agentId: "restart", limit: 5 };
        expect(JSON.stringify(await second.search(query))).toBe(JSON.stringify(await first.search(query)));
      } finally {
        await second.close();
      }
    } finally {
      await first.close();
      await dropPrefix(prefix);
    }
  }, 60_000);

  it("pages a corpus past one batch: getMore's int64 cursor round-trips against the real server", async () => {
    // READ_BATCH is 1000, and the kit corpus is ~17 records — without this test the pagination
    // path (cursor-id round-trip, `nextBatch` shape) would be proven only against replies the
    // recording fake imagined, which is the one way it could fail silently at scale with every
    // test green. 1100 records force at least one live getMore.
    const prefix = `conformance_paging_${process.pid}_${Date.now()}`;
    const store = await MongoDbMemoryStore.open({
      embedder: null,
      lexical: null,
      database: DATABASE,
      collectionPrefix: prefix,
      mongo: { host: MONGO_HOST, port: MONGO_PORT, username: MONGO_USERNAME, password: MONGO_PASSWORD }
    });
    try {
      const total = 1100;
      for (let i = 0; i < total; i += 1) {
        await store.putExact({
          id: `mem_page_${String(i).padStart(4, "0")}`,
          scope: "agent",
          agentId: "paging",
          content: `paged record ${i}`,
          tags: [],
          importance: 0.5,
          createdAt: "2026-08-08T00:00:00.000Z",
          updatedAt: "2026-08-08T00:00:00.000Z"
        });
      }
      const listed = await store.list();
      expect(listed.length).toBe(total);
      // seq order survives paging: the ids come back in insertion order, not batch-arrival order.
      expect(listed.map((record) => record.id)).toEqual(
        Array.from({ length: total }, (_, i) => `mem_page_${String(i).padStart(4, "0")}`)
      );
    } finally {
      await store.close();
      await dropPrefix(prefix);
    }
  }, 120_000);

  it("rejects a wrong credential through the real SCRAM exchange — auth is measured, not assumed", async () => {
    const wrong = createMongoWireClient({ host: MONGO_HOST, port: MONGO_PORT, username: MONGO_USERNAME, password: "not-the-password" });
    try {
      await expect(wrong.command(DATABASE, { ping: 1 })).rejects.toThrow(/mongodb:/);
    } finally {
      await wrong.close?.();
    }
  }, 30_000);
});

describe.skipIf(live)("MongoDbMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${MONGO_HOST}:${MONGO_PORT} — start one with: docker run -d -p 57017:27017 -e MONGO_INITDB_ROOT_USERNAME=omega -e MONGO_INITDB_ROOT_PASSWORD=omega-conformance mongo:8`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
