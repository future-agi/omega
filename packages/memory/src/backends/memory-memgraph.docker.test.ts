import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { MemgraphMemoryStore, createBoltQueryClient, memgraphStorageInfo } from "./memory-memgraph.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Memgraph driver — and, inseparably, for the hand-rolled Bolt
 * client beneath it: the conformance kit against a REAL daemon over a protocol this repository
 * implements itself. Reachability-gated exactly as its siblings are.
 *
 *   docker run -d --name omega-graph-memgraph -p 57694:7687 memgraph/memgraph:latest
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-memgraph.docker.test.ts
 *
 * The gate runs `SHOW STORAGE INFO`, a MEMGRAPH-ONLY statement, and this is the sharpest instance
 * of the valkey lesson in the program so far: Memgraph's Bolt handshake advertises
 * `Neo4j/v5.11.0 compatible graph database server - Memgraph`, so a probe that trusted the server
 * banner would call this Neo4j, and a probe that required "not Neo4j" would reject it. Only
 * running a statement no Neo4j has settles it.
 */

const HOST = process.env.OMEGA_TEST_MEMGRAPH_HOST ?? "127.0.0.1";
const PORT = Number(process.env.OMEGA_TEST_MEMGRAPH_PORT ?? "57694");

async function reachable(): Promise<boolean> {
  const probe = createBoltQueryClient({ host: HOST, port: PORT, connectTimeoutMs: 8000 });
  try {
    return await Promise.race([
      memgraphStorageInfo(probe),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 12_000))
    ]);
  } catch {
    return false;
  } finally {
    await probe.close?.();
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

describe.skipIf(!live)("MemgraphMemoryStore conformance (real daemon)", () => {
  it("negotiates Bolt 4.4 and answers a Memgraph-only statement", async () => {
    const client = createBoltQueryClient({ host: HOST, port: PORT });
    try {
      // The server this suite measured is the one that CLAIMS to be Neo4j in its banner; the
      // identity rests on the statement, not on the string.
      expect(await memgraphStorageInfo(client)).toBe(true);
      const answer = await client.run("RETURN $n AS n, $s AS s", { n: 7, s: "é café" });
      expect(answer.fields).toEqual(["n", "s"]);
      expect(answer.values[0]).toEqual([7, "é café"]);
    } finally {
      await client.close?.();
    }
  }, 60_000);

  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "memgraph",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const keyPrefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await MemgraphMemoryStore.open({ ...legs, keyPrefix, memgraph: { host: HOST, port: PORT } });
          prefixes.set(store, keyPrefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact vector by 1e-9 FROM OUTSIDE the
        // store (a SECOND Bolt connection), so a green base arm is provably reading what Memgraph
        // stores, not a shadow the process kept.
        perturbStoredVector: async (store, recordId) => {
          const keyPrefix = prefixes.get(store);
          if (keyPrefix === undefined) {
            return false;
          }
          const client = createBoltQueryClient({ host: HOST, port: PORT });
          try {
            const read = await client.run(
              "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord {rid:$rid}) RETURN v.vec AS vec",
              { prefix: keyPrefix, space: EMBEDDER.id ?? "unknown", rid: recordId }
            );
            const stored = read.values[0]?.[0];
            if (typeof stored !== "string") {
              return false;
            }
            const vector = JSON.parse(stored) as number[];
            vector[0] = (vector[0] ?? 0) + 1e-9;
            await client.run(
              "MATCH (v:OmegaVector {prefix:$prefix, space:$space})-[:VECTOR_OF]->(r:OmegaRecord {rid:$rid}) SET v.vec=$vec",
              { prefix: keyPrefix, space: EMBEDDER.id ?? "unknown", rid: recordId, vec: JSON.stringify(vector) }
            );
            return true;
          } finally {
            await client.close?.();
          }
        },
        dispose: async (store) => {
          await (store as MemgraphMemoryStore).dropPrefix();
          await (store as MemgraphMemoryStore).close();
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
  }, 600_000);

  it("vectors survive a restart: a second store on the same prefix re-embeds nothing", async () => {
    const keyPrefix = `conformance_restart_${process.pid}_${Date.now()}`;
    const open = () => MemgraphMemoryStore.open({ embedder: EMBEDDER, graph: true, lexical: true, keyPrefix, memgraph: { host: HOST, port: PORT } });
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
      await first.dropPrefix();
      await first.close();
    }
  }, 180_000);

  it("round-trips a record whose JSON is full of Cypher metacharacters", async () => {
    const keyPrefix = `conformance_hostile_${process.pid}_${Date.now()}`;
    const store = await MemgraphMemoryStore.open({ embedder: null, lexical: null, keyPrefix, memgraph: { host: HOST, port: PORT } });
    try {
      const nasty = `' OR 1=1 // "quotes" \\backslash é café 0.12345678901234568 1e-9\nnewline`;
      const written = await store.put({ scope: "agent", agentId: "hostile", content: nasty, tags: ["t"], importance: 0.5 });
      const [read] = await store.list();
      expect(read?.content).toBe(nasty);
      expect(JSON.stringify(read)).toBe(JSON.stringify(written));
    } finally {
      await store.dropPrefix();
      await store.close();
    }
  }, 120_000);

  it("survives a statement the server REFUSES, and stays usable — the RESET path", async () => {
    // A FAILURE poisons a Bolt connection until RESET; without the client's RESET this second
    // statement would come back IGNORED forever. Bought against the real server rather than argued.
    const client = createBoltQueryClient({ host: HOST, port: PORT });
    try {
      await expect(client.run("THIS IS NOT CYPHER")).rejects.toThrow(/RUN failed/);
      expect((await client.run("RETURN 1 AS ok")).values[0]).toEqual([1]);
    } finally {
      await client.close?.();
    }
  }, 60_000);

  it("carries a payload larger than one Bolt chunk intact", async () => {
    // 65535 bytes is the chunk ceiling; a record past it exercises the multi-chunk write AND the
    // de-chunker's reassembly against a real socket rather than against a synthetic buffer.
    const keyPrefix = `conformance_big_${process.pid}_${Date.now()}`;
    const store = await MemgraphMemoryStore.open({ embedder: null, lexical: null, keyPrefix, memgraph: { host: HOST, port: PORT } });
    try {
      const big = `${"payload ".repeat(12_000)}é`;
      expect(Buffer.byteLength(big)).toBeGreaterThan(65_535);
      const written = await store.put({ scope: "agent", agentId: "big", content: big, tags: [], importance: 0.5 });
      const [read] = await store.list();
      expect(read?.content).toBe(big);
      expect(JSON.stringify(read)).toBe(JSON.stringify(written));
    } finally {
      await store.dropPrefix();
      await store.close();
    }
  }, 120_000);
});

describe.skipIf(live)("MemgraphMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing answering SHOW STORAGE INFO at ${HOST}:${PORT} — start one with: docker run -d -p 57694:7687 memgraph/memgraph:latest`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
