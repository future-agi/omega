import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { RedisMemoryStore } from "./memory-redis.js";
import { createRedisRespClient } from "./memory-redis-client.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Redis driver: the conformance kit against a REAL daemon.
 * Reachability-gated exactly as the pgvector/Qdrant/Chroma twins are, and for the same reason —
 * a skipped suite is an honest report, a fake-passing one counts a backend nobody measured.
 *
 *   docker run -d --name omega-integrations-redis -p 56379:6379 redis:7-alpine
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-redis.docker.test.ts
 *
 * Keys are uniquely prefixed per store and deleted in `dispose`. Note the daemon is PLAIN redis:7
 * — no Redis Stack, no modules — which is the driver's whole claim: the ranking law is in-process
 * and the backend's job is exact storage.
 */

const REDIS_HOST = process.env.OMEGA_TEST_REDIS_HOST ?? "127.0.0.1";
const REDIS_PORT = Number(process.env.OMEGA_TEST_REDIS_PORT ?? "56379");

async function reachable(): Promise<boolean> {
  const probe = createRedisRespClient({ host: REDIS_HOST, port: REDIS_PORT });
  try {
    const pong = await Promise.race([
      probe.send("PING"),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 1500))
    ]);
    return pong === "PONG";
  } catch {
    return false;
  } finally {
    await probe.close?.();
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

/** Delete every key under a prefix — raw client, so `dispose` cannot depend on the driver. */
async function dropPrefix(prefix: string): Promise<void> {
  const raw = createRedisRespClient({ host: REDIS_HOST, port: REDIS_PORT });
  try {
    const keys = await raw.send("KEYS", `${prefix}:*`);
    for (const key of Array.isArray(keys) ? keys : []) {
      if (typeof key === "string") {
        await raw.send("DEL", key);
      }
    }
  } finally {
    await raw.close?.();
  }
}

describe.skipIf(!live)("RedisMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "redis",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await RedisMemoryStore.open({
            ...legs,
            keyPrefix: prefix,
            redis: { host: REDIS_HOST, port: REDIS_PORT }
          });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact vector by 1e-9 FROM OUTSIDE the
        // store (a second raw RESP connection), so a green base arm is provably reading what
        // Redis stores, not a shadow the process kept.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const raw = createRedisRespClient({ host: REDIS_HOST, port: REDIS_PORT });
          try {
            const key = `${prefix}:vectors:${EMBEDDER.id}`;
            const exact = await raw.send("HGET", key, recordId);
            if (typeof exact !== "string") {
              return false;
            }
            const vector = JSON.parse(exact) as number[];
            vector[0] = (vector[0] ?? 0) + 1e-9;
            await raw.send("HSET", key, recordId, JSON.stringify(vector));
            return true;
          } finally {
            await raw.close?.();
          }
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          await (store as RedisMemoryStore).close();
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
      RedisMemoryStore.open({
        embedder: EMBEDDER,
        graph: true,
        lexical: true,
        keyPrefix: prefix,
        redis: { host: REDIS_HOST, port: REDIS_PORT }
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
});

describe.skipIf(live)("RedisMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${REDIS_HOST}:${REDIS_PORT} — start one with: docker run -d -p 56379:6379 redis:7-alpine`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
