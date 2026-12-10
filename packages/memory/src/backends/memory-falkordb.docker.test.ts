import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { FalkorDbMemoryStore, falkorDecode, falkorEncode, falkorGraphModulePresent, falkorQuery } from "./memory-falkordb.js";
import { createRedisRespClient } from "./memory-redis-client.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the FalkorDB driver: the conformance kit against a REAL daemon.
 * Reachability-gated exactly as the pgvector/Qdrant/Chroma/Redis twins are, and for the same
 * reason — a skipped suite is an honest report, a fake-passing one counts a backend nobody
 * measured.
 *
 *   docker run -d --name omega-graph-falkordb -p 56391:6379 falkordb/falkordb:latest
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-falkordb.docker.test.ts
 *
 * The gate asserts the GRAPH MODULE, not the port: FalkorDB answers `PING` with `PONG` and reports
 * `redis_version:8.6.3` in `INFO server`, so a plain redis:7 on this port would pass any probe
 * that only spoke Redis. That is the valkey lesson (identity, not an open port) applied to a
 * server that is genuinely a Redis — the module is the only thing that makes it a graph database.
 *
 * Each store gets its own GRAPH KEY, dropped in `dispose`.
 */

const HOST = process.env.OMEGA_TEST_FALKORDB_HOST ?? "127.0.0.1";
const PORT = Number(process.env.OMEGA_TEST_FALKORDB_PORT ?? "56391");

/** The gate is generous with time on purpose: a loaded host answers slowly, and a gate that times
 * out on a healthy daemon reports "absent" for a backend that is right there. It is NOT generous
 * about identity — it asks for the graph module, which is the assertion that caught a real hijack
 * of this very port during this lane (an unrelated ssh forward bound it, so TCP connected and
 * nothing answered; the suite skipped honestly instead of inventing a cell). */
async function reachable(): Promise<boolean> {
  const probe = createRedisRespClient({ host: HOST, port: PORT });
  try {
    return await Promise.race([
      falkorGraphModulePresent(probe),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000))
    ]);
  } catch {
    return false;
  } finally {
    await probe.close?.();
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

/** Drop a graph key with a RAW client, so teardown cannot depend on the driver under test. */
async function dropGraph(name: string): Promise<void> {
  const raw = createRedisRespClient({ host: HOST, port: PORT });
  try {
    await raw.send("GRAPH.DELETE", name);
  } catch {
    /* a graph that was never written is already gone */
  } finally {
    await raw.close?.();
  }
}

describe.skipIf(!live)("FalkorDbMemoryStore conformance (real daemon)", () => {
  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const graphs = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "falkordb",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const graphName = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await FalkorDbMemoryStore.open({ ...legs, graphName, redis: { host: HOST, port: PORT } });
          graphs.set(store, graphName);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact vector by 1e-9 FROM OUTSIDE the
        // store (a second raw RESP connection issuing its own GRAPH.QUERY), so a green base arm is
        // provably reading what FalkorDB stores, not a shadow the process kept.
        perturbStoredVector: async (store, recordId) => {
          const graphName = graphs.get(store);
          if (graphName === undefined) {
            return false;
          }
          const raw = createRedisRespClient({ host: HOST, port: PORT });
          try {
            const read = await raw.send(
              "GRAPH.QUERY",
              graphName,
              falkorQuery("MATCH (v:Vector {space:$space})-[:VECTOR_OF]->(r:Record {rid:$rid}) RETURN v.vec", {
                space: EMBEDDER.id ?? "unknown",
                rid: recordId
              })
            );
            const encoded = Array.isArray(read) && Array.isArray(read[1]) ? (read[1] as unknown[][])[0]?.[0] : undefined;
            if (typeof encoded !== "string") {
              return false;
            }
            const vector = JSON.parse(falkorDecode(encoded)) as number[];
            vector[0] = (vector[0] ?? 0) + 1e-9;
            await raw.send(
              "GRAPH.QUERY",
              graphName,
              falkorQuery("MATCH (v:Vector {space:$space})-[:VECTOR_OF]->(r:Record {rid:$rid}) SET v.vec=$vec", {
                space: EMBEDDER.id ?? "unknown",
                rid: recordId,
                vec: JSON.stringify(vector)
              })
            );
            return true;
          } finally {
            await raw.close?.();
          }
        },
        dispose: async (store) => {
          const graphName = graphs.get(store);
          await (store as FalkorDbMemoryStore).close();
          if (graphName !== undefined) {
            await dropGraph(graphName);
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
  }, 300_000);

  it("vectors survive a restart: a second store on the same graph re-embeds nothing", async () => {
    const graphName = `conformance_restart_${process.pid}_${Date.now()}`;
    const open = () => FalkorDbMemoryStore.open({ embedder: EMBEDDER, graph: true, lexical: true, graphName, redis: { host: HOST, port: PORT } });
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
      await dropGraph(graphName);
    }
  }, 120_000);

  it("round-trips a record whose JSON is full of Cypher metacharacters", async () => {
    // The base64url construction's whole point: this content would end the string literal, comment
    // out the rest of the statement, or both, if values were escaped rather than encoded.
    const graphName = `conformance_hostile_${process.pid}_${Date.now()}`;
    const store = await FalkorDbMemoryStore.open({ embedder: null, lexical: null, graphName, redis: { host: HOST, port: PORT } });
    try {
      const nasty = `' OR 1=1 // "quotes" \\backslash é café 0.12345678901234568 1e-9\nnewline`;
      const written = await store.put({ scope: "agent", agentId: "hostile", content: nasty, tags: ["t"], importance: 0.5 });
      const [read] = await store.list();
      expect(read?.content).toBe(nasty);
      expect(JSON.stringify(read)).toBe(JSON.stringify(written));
    } finally {
      await store.close();
      await dropGraph(graphName);
    }
  }, 60_000);

  it("REFUSES a truncated load rather than reporting a smaller corpus", async () => {
    // Drive the guard against the REAL server by lowering ITS OWN `RESULTSET_SIZE` under a store
    // that already holds more records than that, then restore it. Both doors are asserted, because
    // the guard covers both and a test that only knew about one would let the other rot: an
    // ALREADY-OPEN store must refuse the record load, and a NEW store must refuse at `open`, where
    // the sequence load hits the same ceiling first.
    const raw = createRedisRespClient({ host: HOST, port: PORT });
    const graphName = `conformance_trunc_${process.pid}_${Date.now()}`;
    const store = await FalkorDbMemoryStore.open({ embedder: null, lexical: null, graphName, redis: { host: HOST, port: PORT } });
    try {
      for (let i = 0; i < 3; i += 1) {
        await store.put({ scope: "agent", agentId: "trunc", content: `note ${i}`, tags: [], importance: 0.5 });
      }
      expect(await store.list()).toHaveLength(3);
      await raw.send("GRAPH.CONFIG", "SET", "RESULTSET_SIZE", "2");

      // A store that learned the old ceiling still re-reads it per load, so it refuses too.
      const reopened = await FalkorDbMemoryStore.open({ embedder: null, lexical: null, graphName, redis: { host: HOST, port: PORT } }).then(
        () => "opened",
        (error: Error) => error.message
      );
      expect(reopened, "a NEW store refuses at open, where the sequence load hits the ceiling").toMatch(/RESULTSET_SIZE \(2\)/);

      const clamped = await FalkorDbMemoryStore.open({
        embedder: null,
        lexical: null,
        graphName: `${graphName}_empty`,
        redis: { host: HOST, port: PORT }
      });
      for (let i = 0; i < 3; i += 1) {
        await clamped.put({ scope: "agent", agentId: "trunc", content: `note ${i}`, tags: [], importance: 0.5 });
      }
      await expect(clamped.list(), "an ALREADY-OPEN store refuses the record load").rejects.toThrow(/RESULTSET_SIZE \(2\)/);
      await clamped.close();
      await dropGraph(`${graphName}_empty`);
    } finally {
      await raw.send("GRAPH.CONFIG", "SET", "RESULTSET_SIZE", "10000");
      await raw.close?.();
      await store.close();
      await dropGraph(graphName);
    }
  }, 60_000);

  it("keeps the graph key out of the query text even when it is hostile", async () => {
    const graphName = `conformance_key_${process.pid}' RETURN 1 //`;
    const store = await FalkorDbMemoryStore.open({ embedder: null, lexical: null, graphName, redis: { host: HOST, port: PORT } });
    try {
      await store.put({ scope: "agent", agentId: "k", content: "in a graph with a hostile name", tags: [], importance: 0.5 });
      expect((await store.list())[0]?.content).toBe("in a graph with a hostile name");
      expect(falkorQuery("MATCH (n) RETURN n")).toBe("MATCH (n) RETURN n");
      expect(falkorEncode(graphName)).toMatch(/^[A-Za-z0-9_-]*$/);
    } finally {
      await store.close();
      await dropGraph(graphName);
    }
  }, 60_000);
});

describe.skipIf(live)("FalkorDbMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing with the FalkorDB graph module answered ${HOST}:${PORT} — start one with: docker run -d -p 56391:6379 falkordb/falkordb:latest`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
