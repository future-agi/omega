import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import {
  HydraDbMemoryStore,
  createHydraDbQueryClient,
  hydraDbHealthz,
  hydraDbVectorNodeId,
} from "./memory-hydradb.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";

/**
 * Live conformance for the HydraDB driver. Reachability-gated: the suite skips when
 * `GET /healthz` does not answer. CI starts no HydraDB server.
 *
 *   docker run ... ghcr.io/hydra-db/hydradb:latest   # GRAPH_CYPHER_ENGINE=experimental is the image default
 *   pnpm --filter @omega/memory exec vitest run src/backends/memory-hydradb.docker.test.ts
 */

const URL =
  process.env.OMEGA_TEST_HYDRADB_URL ?? process.env.HYDRADB_URL ?? "http://127.0.0.1:8443";
const TOKEN =
  process.env.OMEGA_TEST_HYDRADB_TOKEN ??
  process.env.HYDRADB_TOKEN ??
  "local-development-token-32-bytes";
const GRAPH = process.env.OMEGA_TEST_HYDRADB_GRAPH ?? process.env.HYDRADB_GRAPH ?? "default";

async function reachable(): Promise<boolean> {
  try {
    return await Promise.race([
      hydraDbHealthz(URL),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 12_000)),
    ]);
  } catch {
    return false;
  }
}
const live = await reachable();

const EMBEDDER = createForgeEmbedder(32);

function connection() {
  return { url: URL, token: TOKEN, graphId: GRAPH };
}

describe.skipIf(!live)("HydraDbMemoryStore conformance (real daemon)", () => {
  it("answers GET /healthz and a parameterized RETURN", async () => {
    expect(await hydraDbHealthz(URL)).toBe(true);
    const client = createHydraDbQueryClient(connection());
    const answer = await client.run("RETURN $n AS n, $s AS s", { n: 7, s: "é café" });
    expect(answer.fields).toEqual(["n", "s"]);
    expect(answer.values[0]).toEqual([7, "é café"]);
  }, 60_000);

  it("meets the full bar: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "hydradb",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const keyPrefix = `conformance_${process.pid}_${Date.now()}_${counter}`;
          const store = await HydraDbMemoryStore.open({ ...legs, keyPrefix, ...connection() });
          prefixes.set(store, keyPrefix);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        perturbStoredVector: async (store, recordId) => {
          const keyPrefix = prefixes.get(store);
          if (keyPrefix === undefined) {
            return false;
          }
          const client = createHydraDbQueryClient(connection());
          const space = EMBEDDER.id ?? "unknown";
          const vid = hydraDbVectorNodeId(keyPrefix, space, recordId);
          const read = await client.run(
            "MATCH (v:OmegaVector {id: $id}) WHERE v.prefix = $prefix RETURN v.vec AS vec",
            { prefix: keyPrefix, id: vid },
          );
          const stored = read.values[0]?.[0];
          if (typeof stored !== "string") {
            return false;
          }
          const vector = JSON.parse(stored) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          await client.run(
            "MATCH (v:OmegaVector {id: $id}) WHERE v.prefix = $prefix SET v.vec = $vec",
            { prefix: keyPrefix, id: vid, vec: JSON.stringify(vector) },
          );
          return true;
        },
        dispose: async (store) => {
          await (store as HydraDbMemoryStore).dropPrefix();
          await (store as HydraDbMemoryStore).close();
        },
      },
      { embedder: EMBEDDER, graph: true, lexical: true },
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
      HydraDbMemoryStore.open({
        embedder: EMBEDDER,
        graph: true,
        lexical: true,
        keyPrefix,
        ...connection(),
      });
    const first = await open();
    try {
      await first.put({
        scope: "agent",
        agentId: "restart",
        content: "durable vector proof",
        tags: [],
        importance: 0.5,
      });
      expect(await first.indexVectors()).toBe(1);
      const second = await open();
      try {
        expect(await second.indexVectors()).toBe(0);
        const query = {
          text: "durable vector proof",
          scopes: ["agent" as const],
          agentId: "restart",
          limit: 5,
        };
        expect(JSON.stringify(await second.search(query))).toBe(
          JSON.stringify(await first.search(query)),
        );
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
    const store = await HydraDbMemoryStore.open({
      embedder: null,
      lexical: null,
      keyPrefix,
      ...connection(),
    });
    try {
      const nasty = `' OR 1=1 // "quotes" \\backslash é café 0.12345678901234568 1e-9\nnewline`;
      const written = await store.put({
        scope: "agent",
        agentId: "hostile",
        content: nasty,
        tags: ["t"],
        importance: 0.5,
      });
      const [read] = await store.list();
      expect(read?.content).toBe(nasty);
      expect(JSON.stringify(read)).toBe(JSON.stringify(written));
    } finally {
      await store.dropPrefix();
      await store.close();
    }
  }, 120_000);

  it("surfaces a statement the server refuses as a named error", async () => {
    const client = createHydraDbQueryClient(connection());
    await expect(client.run("THIS IS NOT CYPHER")).rejects.toThrow(/hydradb/);
    const ok = await client.run("RETURN $n AS n", { n: 1 });
    expect(ok.values[0]).toEqual([1]);
  }, 60_000);
});

describe.skipIf(live)("HydraDbMemoryStore conformance (daemon absent)", () => {
  it.skip(`skipped honestly: nothing answering GET /healthz at ${URL} — start HydraDB with the docker run in USING-HYDRADB.md`, () => {
    /* The named skip IS the honest report; a fake pass here would count a backend nobody measured. */
  });
});
