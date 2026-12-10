import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { Neo4jMemoryStore, createNeo4jQueryClient, neo4jQueryApiPresent } from "./memory-neo4j.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * THE EQUIVALENCE EVIDENCE for the Neo4j driver: the conformance kit against a REAL daemon.
 * Reachability-gated exactly as its siblings are, and for the same reason — a skipped suite is an
 * honest report, a fake-passing one counts a backend nobody measured.
 *
 *   docker run -d --name omega-graph-neo4j -p 57484:7474 -e NEO4J_AUTH=neo4j/omegaconformance \
 *     -e NEO4J_server_memory_heap_max__size=512m -e NEO4J_server_memory_pagecache_size=128m neo4j:5
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-neo4j.docker.test.ts
 *
 * The gate reads the server's own discovery document, so it asserts the PRODUCT, the VERSION and
 * the presence of the v2 Query API rather than an open port — the valkey lesson. It caught a real
 * hijack of this lane's ports during the session (an unrelated ssh forward bound them, so TCP
 * connected and nothing answered) and skipped instead of inventing a cell.
 *
 * Neo4j Community serves exactly ONE database, so each store is isolated by a `prefix` PROPERTY
 * and torn down with a prefix-scoped `DETACH DELETE`. Bolt is deliberately NOT used here even
 * though this tranche ships a Bolt client — see the driver's module header.
 */

const URL = process.env.OMEGA_TEST_NEO4J_URL ?? "http://127.0.0.1:57484";
const USER = process.env.OMEGA_TEST_NEO4J_USER ?? "neo4j";
const PASSWORD = process.env.OMEGA_TEST_NEO4J_PASSWORD ?? "omegaconformance";

const discovery = await Promise.race([
  neo4jQueryApiPresent(URL),
  new Promise<{ present: boolean }>((resolve) => setTimeout(() => resolve({ present: false }), 15_000))
]);
const live = discovery.present;

const EMBEDDER = createForgeEmbedder(32);
const raw = () => createNeo4jQueryClient({ url: URL, username: USER, password: PASSWORD });

describe.skipIf(!live)("Neo4jMemoryStore conformance (real daemon)", () => {
  it("is a real Neo4j serving the v2 Query API, not merely an open port", () => {
    expect(discovery.present).toBe(true);
    expect(discovery.version, "the discovery document must name a version").toMatch(/^\d+\.\d+/);
  });

  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "neo4j",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const keyPrefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await Neo4jMemoryStore.open({ ...legs, keyPrefix, neo4j: { url: URL, username: USER, password: PASSWORD } });
          prefixes.set(store, keyPrefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted exact vector by 1e-9 FROM OUTSIDE the
        // store (its own Query API client, its own request), so a green base arm is provably
        // reading what Neo4j stores, not a shadow the process kept.
        perturbStoredVector: async (store, recordId) => {
          const keyPrefix = prefixes.get(store);
          if (keyPrefix === undefined) {
            return false;
          }
          const client = raw();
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
        },
        dispose: async (store) => {
          await (store as Neo4jMemoryStore).dropPrefix();
          await (store as Neo4jMemoryStore).close();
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
    const open = () =>
      Neo4jMemoryStore.open({ embedder: EMBEDDER, graph: true, lexical: true, keyPrefix, neo4j: { url: URL, username: USER, password: PASSWORD } });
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
    const store = await Neo4jMemoryStore.open({
      embedder: null,
      lexical: null,
      keyPrefix,
      neo4j: { url: URL, username: USER, password: PASSWORD }
    });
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

  it("keeps two prefixes on the ONE database from seeing each other", async () => {
    // Community edition has no second database, so this property is what per-store isolation
    // rests on and it is measured rather than assumed.
    const base = `conformance_iso_${process.pid}_${Date.now()}`;
    const open = (suffix: string) =>
      Neo4jMemoryStore.open({
        embedder: null,
        lexical: null,
        keyPrefix: `${base}_${suffix}`,
        neo4j: { url: URL, username: USER, password: PASSWORD }
      });
    const alpha = await open("alpha");
    const beta = await open("beta");
    try {
      await alpha.put({ scope: "agent", agentId: "shared", content: "ALPHASECRET only alpha holds this", tags: [], importance: 0.5 });
      await beta.put({ scope: "agent", agentId: "shared", content: "BETASECRET only beta holds this", tags: [], importance: 0.5 });
      const query = { text: "SECRET", scopes: ["agent" as const], agentId: "shared", limit: 20 };
      expect((await alpha.search(query)).every((hit) => !hit.record.content.includes("BETASECRET"))).toBe(true);
      expect((await beta.search(query)).every((hit) => !hit.record.content.includes("ALPHASECRET"))).toBe(true);
      expect(await alpha.list()).toHaveLength(1);
      expect(await beta.list()).toHaveLength(1);
    } finally {
      await alpha.dropPrefix();
      await beta.dropPrefix();
      await alpha.close();
      await beta.close();
    }
  }, 180_000);
});

describe.skipIf(live)("Neo4jMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: no Neo4j v2 Query API answered ${URL} — start one with: docker run -d -p 57484:7474 -e NEO4J_AUTH=neo4j/omegaconformance neo4j:5`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
