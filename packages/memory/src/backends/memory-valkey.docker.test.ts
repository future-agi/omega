import { describe, expect, it } from "vitest";

import { createRedisRespClient } from "./memory-redis-client.js";
import { RedisMemoryStore } from "./memory-redis.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for Valkey — the Linux Foundation fork of Redis that AWS, Google and
 * Oracle moved to after the 2024 licence change, and a SEPARATE store on mem0's list
 * (`mem0/vector_stores/valkey.py`, distinct from `redis.py`).
 *
 *   docker run -d --name omega-integrations-valkey -p 56380:6379 --memory 64m valkey/valkey:8-alpine
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-valkey.docker.test.ts
 *
 * ## The disclosure this file exists to make loudly
 *
 * There is NO Valkey driver. This suite runs `RedisMemoryStore` and the hand-rolled RESP2 client,
 * UNMODIFIED, against a Valkey daemon. What is measured, therefore, is not a new driver but a
 * second SERVER: Valkey 8.1.9 (which answers `INFO server` with `valkey_version:8.1.9` beside a
 * compatibility `redis_version:7.2.4`) meets the same bar as redis:7 — byte-identical results,
 * falsifiers red, canary firing, clamp holding — through the same code.
 *
 * That is worth counting and worth stating plainly, because the two readings differ:
 *
 *  - The honest count is of SERVERS a user can point this at and get a kit-PASS from, and Valkey is
 *    a different server with a different project, release cadence and licence. mem0 counts it
 *    separately for the same reason.
 *  - The honest engineering claim is that this cost ZERO new driver code — which is evidence about
 *    the seam (RESP2 is a protocol, not a product), not evidence of a second integration effort.
 *
 * Anyone reading a "backends" number should read both sentences. The tranche page prints them.
 */

const VALKEY = (process.env.OMEGA_TEST_VALKEY ?? "127.0.0.1:56380").split(":");
const HOST = VALKEY[0] ?? "127.0.0.1";
const PORT = Number(VALKEY[1] ?? 6379);

async function reachable(): Promise<boolean> {
  const probe = createRedisRespClient({ host: HOST, port: PORT });
  try {
    const pong = await Promise.race([
      probe.send("PING"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000))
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
const REDIS_OPTIONS = { host: HOST, port: PORT };

async function raw(...args: string[]): Promise<unknown> {
  const client = createRedisRespClient(REDIS_OPTIONS);
  try {
    return await client.send(...args);
  } finally {
    await client.close?.();
  }
}

describe.skipIf(!live)("RedisMemoryStore against a Valkey daemon", () => {
  it("is talking to VALKEY, not to Redis — the claim this file makes rests on which server answered", async () => {
    const info = await raw("INFO", "server");
    expect(typeof info).toBe("string");
    expect(String(info)).toMatch(/valkey_version:/);
  });

  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "valkey",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await RedisMemoryStore.open({ ...legs, keyPrefix: prefix, redis: REDIS_OPTIONS });
          prefixes.set(store, prefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier, applied through a SECOND raw connection this test opens —
        // never through the store's API.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          if (prefix === undefined) {
            return false;
          }
          const key = `${prefix}:vectors:${EMBEDDER.id}`;
          const exact = await raw("HGET", key, recordId);
          if (typeof exact !== "string") {
            return false;
          }
          const vector = JSON.parse(exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          await raw("HSET", key, recordId, JSON.stringify(vector));
          return true;
        },
        dispose: async (store) => {
          const prefix = prefixes.get(store);
          await (store as RedisMemoryStore).close();
          if (prefix !== undefined) {
            const keys = await raw("KEYS", `${prefix}:*`);
            for (const key of Array.isArray(keys) ? keys : []) {
              if (typeof key === "string") {
                await raw("DEL", key);
              }
            }
          }
        }
      },
      { embedder: EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.arms.find((arm) => arm.arm === "base")?.identical).toBe(true);
    for (const falsifier of ["F-seed-perturb", "F-embed-perturb-1e-9", "F-stored-perturb"]) {
      expect(report.arms.find((arm) => arm.arm === falsifier)?.identical, `${falsifier} must go red`).toBe(false);
    }
    expect(report.canaryFired).toBe(true);
    expect(report.worlds.find((world) => world.world === "REAL")?.leaks).toBe(0);
    const clamp = report.worlds.find((world) => world.world === "CLAMP");
    expect(clamp?.leaks).toBe(0);
    expect(clamp?.hostileCalls ?? 0).toBeGreaterThan(0);
  }, 300_000);
});

describe.skipIf(live)("RedisMemoryStore against a Valkey daemon (absent)", () => {
  it.skip(`skipped honestly: nothing reachable at ${HOST}:${PORT} — start one with the docker run in this file's header`, () => {
    /* The named skip IS the honest report; a fake pass here would count a server nobody measured. */
  });
});
