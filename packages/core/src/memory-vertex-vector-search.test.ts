import { describe, expect, it } from "vitest";

import { runMemoryStoreConformance, seedMemoryStoreExact } from "@omega/memory/conformance";
import {
  VertexVectorSearchMemoryStore,
  VertexVectorSearchRequestError,
  vertexVectorSearchDatapointId,
  vertexVectorSearchVectorDatapointId,
  type VertexVectorSearchStoreOptions,
  type VertexVectorSearchTransport
} from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService, type VertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { memoryRecordEmbeddingText } from "@omega/memory/machinery";
import { createForgeEmbedder } from "./runtime-tool-forge.js";
import type { MemoryStore } from "@omega/memory/stores";
import type { MemoryRecord } from "./types.js";

/**
 * Driver wiring AND the conformance kit for the Vertex AI Vector Search backend — both against the
 * FAKE service (`memory-vertex-vector-search-fake.ts`), because the real one is SaaS: no daemon a
 * runner can start, an index that deploys in tens of minutes and bills per node-hour. The verdict
 * this file buys is therefore **KIT-PASS(FAKE)**: it proves the DRIVER's logic — the law above the
 * backend, the string round-trips, the falsifiers, the tenancy sweep — against a transport that
 * implements the published v1 discovery semantics, float32 truncation of `featureVector` included.
 * What a fake CANNOT prove is the service's actual behaviour — first among the assumptions that
 * `readIndexDatapoints` returns `embeddingMetadata` byte-identically — and that evidence belongs to
 * `memory-vertex-vector-search.live.test.ts`, which skips visibly without credentials and a
 * deployed index. The two must never be conflated in a published row.
 */

const DIMS = 32;

function openStore(
  fake: VertexVectorSearchFakeService,
  options: Partial<VertexVectorSearchStoreOptions> = {}
): Promise<VertexVectorSearchMemoryStore> {
  return VertexVectorSearchMemoryStore.open({
    indexName: fake.indexName,
    endpointName: fake.endpointName,
    deployedIndexId: fake.deployedIndexId,
    queryBaseUrl: fake.queryBaseUrl,
    vectorDimensions: fake.dimensions,
    transport: fake.transport,
    ...options
  });
}

const RECORD: MemoryRecord = {
  id: "mem_fixed_1",
  scope: "agent",
  agentId: "agent-a",
  content: "supplier scheduling note with awkward floats 0.12345678901234568 and a é",
  tags: ["ops"],
  importance: 0.5,
  createdAt: "2026-08-08T00:00:00.000Z",
  updatedAt: "2026-08-08T00:00:00.000Z"
};

describe("vertexVectorSearchDatapointId", () => {
  it("is deterministic, hex-shaped, and injective across prefix/kind/key boundaries", () => {
    const id = vertexVectorSearchDatapointId("p", "record", "mem_1");
    expect(id).toBe(vertexVectorSearchDatapointId("p", "record", "mem_1"));
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(vertexVectorSearchDatapointId("p", "vector", "mem_1")).not.toBe(id);
    expect(vertexVectorSearchDatapointId("q", "record", "mem_1")).not.toBe(id);
    expect(vertexVectorSearchVectorDatapointId("p", "emb", "mem_1")).not.toBe(vertexVectorSearchVectorDatapointId("p", "emb2", "mem_1"));
  });
});

describe("VertexVectorSearchMemoryStore wiring", () => {
  it("stores the record as a JSON STRING with e1 freight, on the CONTROL plane, restricted to its namespace", async () => {
    const fake = createVertexVectorSearchFakeService();
    const store = await openStore(fake, { embedder: null });
    await store.putExact(RECORD);
    const upsert = fake.calls.find((call) => call.url.endsWith(":upsertDatapoints"))!;
    expect(upsert.url.startsWith(fake.controlBaseUrl)).toBe(true);
    const point = (upsert.body as { datapoints: Record<string, unknown>[] }).datapoints[0]!;
    expect(point.datapointId).toBe(vertexVectorSearchDatapointId("omega_memory", "record", RECORD.id));
    const vector = point.featureVector as number[];
    expect(vector).toHaveLength(DIMS);
    expect(vector[0]).toBe(1); // e1, never zeros — cosine-configured indexes reject a zero norm
    const metadata = point.embeddingMetadata as Record<string, unknown>;
    expect(typeof metadata.record).toBe("string"); // a string, not a Struct — the key-reorder trap
    expect(JSON.parse(metadata.record as string)).toEqual(RECORD);
    expect(point.restricts).toEqual([
      { namespace: "omega_ns", allowList: ["omega_memory"] },
      { namespace: "omega_kind", allowList: ["record"] }
    ]);
  });

  it("a second store on the same prefix learns the roster from the manifest and lists in seq order", async () => {
    const fake = createVertexVectorSearchFakeService();
    const first = await openStore(fake, { embedder: null });
    await first.putExact(RECORD);
    await first.putExact({ ...RECORD, id: "mem_second", content: "second" });
    await first.putExact({ ...RECORD, content: "amended" }); // replacement keeps seq 1
    const second = await openStore(fake, { embedder: null });
    const listed = await second.list();
    expect(listed.map((record) => record.id)).toEqual(["mem_fixed_1", "mem_second"]);
    expect(listed[0]?.content).toBe("amended");
  });

  it("delete removes the record and the current space's vector, and the roster forgets the id", async () => {
    const embedder = createForgeEmbedder(DIMS);
    const fake = createVertexVectorSearchFakeService();
    const store = await openStore(fake, { embedder });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    expect(await store.delete(RECORD.id)).toBe(false);
    const removed = fake.calls.find((call) => call.url.endsWith(":removeDatapoints"))!;
    expect((removed.body as { datapointIds: string[] }).datapointIds).toEqual([
      vertexVectorSearchDatapointId("omega_memory", "record", RECORD.id),
      vertexVectorSearchVectorDatapointId("omega_memory", embedder.id ?? "unknown", RECORD.id)
    ]);
    expect(await store.list()).toEqual([]);
  });

  it("declines vectorSearch without an embedder, and on an empty admitted set without touching the wire", async () => {
    const fake = createVertexVectorSearchFakeService();
    const bare = await openStore(fake, { embedder: null });
    expect(await bare.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
    const embedded = await openStore(fake, { embedder: createForgeEmbedder(DIMS) });
    const before = fake.calls.length;
    expect(await embedded.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(fake.calls.length).toBe(before);
  });

  it("serves the EXACT float64 vector from the metadata string even though the service stores float32", async () => {
    const embedder = createForgeEmbedder(DIMS);
    const fake = createVertexVectorSearchFakeService();
    const store = await openStore(fake, { embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const response = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id], scopes: ["agent"] });
    const served = response?.matches[0]?.vector;
    expect(served).toBeDefined();
    const truth = await embedder.embed(memoryRecordEmbeddingText(RECORD), "document");
    expect(served).toEqual(truth); // float64 equality — the frounded featureVector CANNOT satisfy this
    const stored = fake.datapoints.get(vertexVectorSearchVectorDatapointId("omega_memory", embedder.id ?? "unknown", RECORD.id))!;
    expect(stored.featureVector).not.toEqual(truth); // and the fake really did truncate the freight
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => new Array(DIMS).fill(0.1) as number[],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: new Array(DIMS).fill(0.1) as number[], degraded: true }))
    };
    const fake = createVertexVectorSearchFakeService();
    const store = await openStore(fake, { embedder: degrading });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect([...fake.datapoints.keys()]).not.toContain(vertexVectorSearchVectorDatapointId("omega_memory", "degrading", RECORD.id));
  });

  it("exact mode reads BY ID and never calls findNeighbors; ann mode pushes namespace, kind, space and the admitted ids down as restricts", async () => {
    const embedder = createForgeEmbedder(DIMS);
    const exactFake = createVertexVectorSearchFakeService();
    const exactStore = await openStore(exactFake, { embedder });
    await exactStore.putExact(RECORD);
    await exactStore.indexVectors();
    await exactStore.vectorSearch({ text: "q", recordIds: [RECORD.id], scopes: ["agent"] });
    expect(exactFake.calls.some((call) => call.url.endsWith(":findNeighbors"))).toBe(false);

    const annFake = createVertexVectorSearchFakeService();
    const annStore = await openStore(annFake, { embedder, retrievalMode: "ann", annLimit: 5 });
    await annStore.putExact(RECORD);
    await annStore.indexVectors();
    const response = await annStore.vectorSearch({ text: "supplier", recordIds: [RECORD.id, "mem_other"], scopes: ["agent"] });
    expect(response?.matches.map((match) => match.id)).toEqual([RECORD.id]);
    const neighbors = annFake.calls.find((call) => call.url.endsWith(":findNeighbors"))!;
    expect(neighbors.url.startsWith(annFake.queryBaseUrl)).toBe(true);
    const body = neighbors.body as {
      returnFullDatapoint: boolean;
      queries: { neighborCount: number; datapoint: { restricts: { namespace: string; allowList: string[] }[] } }[];
    };
    expect(body.returnFullDatapoint).toBe(true);
    expect(body.queries[0]?.neighborCount).toBe(5);
    expect(body.queries[0]?.datapoint.restricts).toEqual([
      { namespace: "omega_ns", allowList: ["omega_memory"] },
      { namespace: "omega_kind", allowList: ["vector"] },
      { namespace: "omega_space", allowList: [embedder.id] },
      { namespace: "omega_id", allowList: [RECORD.id, "mem_other"] }
    ]);
  });

  // The service's by-id read is ALL-OR-NOTHING (measured live 2026-08-08; module headers hold the
  // probe): any absent id 404s the whole batch, naming the id. The driver PROBES for absence —
  // fresh manifest at `open`, unembedded vectors in `indexVectors` — so tolerance of exactly that
  // 404 is load-bearing, and tolerance of ANY OTHER 404 would be a store that reads forever-empty
  // instead of failing. Both edges, both directions:
  it("treats the missing-entity 404 as absence on every probing path (fresh open, indexVectors, exact reads)", async () => {
    const embedder = createForgeEmbedder(DIMS);
    const fake = createVertexVectorSearchFakeService();
    const store = await openStore(fake, { embedder }); // learnManifest's read 404s inside — absence, not error
    expect(await store.list()).toEqual([]);
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, id: "mem_second", content: "second" });
    expect(await store.indexVectors()).toBe(2); // the missing-vector probe dropped one named id per 404
    expect(await store.indexVectors()).toBe(0); // now stored: one clean read, nothing re-embedded
    const served = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id, "mem_never_stored"], scopes: ["agent"] });
    expect(served?.matches.map((match) => match.id)).toEqual([RECORD.id]); // absent admitted id ⇒ omitted, not fatal
  });

  it("rethrows any 404 that does not name a requested id — wrong endpoint or alien message fails LOUD, never forever-empty", async () => {
    const fake = createVertexVectorSearchFakeService();
    const failWith = (error: Error): VertexVectorSearchTransport => ({
      request: async (method, url, body) => {
        if (url.endsWith(":readIndexDatapoints")) {
          throw error;
        }
        return fake.transport.request(method, url, body);
      }
    });
    // A 404 whose message is NOT the missing-entity shape (a wrong endpoint answers this way).
    await expect(
      openStore(fake, {
        embedder: null,
        transport: failWith(
          new VertexVectorSearchRequestError("vertex-vector-search POST read -> 404: endpoint not found", 404, {
            error: { code: 404, message: "Endpoint 456 not found", status: "NOT_FOUND" }
          })
        )
      })
    ).rejects.toThrow(/endpoint not found/);
    // A missing-entity 404 naming an id the driver never asked for — tolerated, it could spin or mask.
    await expect(
      openStore(fake, {
        embedder: null,
        transport: failWith(
          new VertexVectorSearchRequestError("vertex-vector-search POST read -> 404: alien entity", 404, {
            error: { code: 404, message: "deadbeef entity does not exist in the dataset", status: "NOT_FOUND" }
          })
        )
      })
    ).rejects.toThrow(/alien entity/);
  });

  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await openStore(createVertexVectorSearchFakeService(), { embedder: null });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(described.retrievalMode).toBe("exact");
    expect(typeof store.vectorSearch).toBe("function");
  });
});

describe("VertexVectorSearchMemoryStore conformance (KIT on the FAKE transport — KIT-PASS(FAKE), never a daemon-proven PASS)", () => {
  it("meets the full bar on the fake: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const EMBEDDER = createForgeEmbedder(DIMS);
    // ONE fake service, many stores: unique datapointPrefix per create, exactly how many real
    // stores would share one deployed index — which makes the base arm ALSO a prefix-isolation
    // proof, since every store's corpus carries the same record ids.
    const fake = createVertexVectorSearchFakeService();
    let counter = 0;
    const prefixes = new Map<MemoryStore, string>();
    const embedders = new Map<MemoryStore, string>();
    const report = await runMemoryStoreConformance(
      {
        name: "vertex-vector-search(fake)",
        legs: "options",
        create: async (legs, bundle) => {
          counter += 1;
          const prefix = `kit_${counter}`;
          const store = await openStore(fake, { ...legs, datapointPrefix: prefix });
          prefixes.set(store, prefix);
          embedders.set(store, (legs.embedder ?? undefined)?.id ?? "unknown");
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted `exact` string OUT OF BAND (fake-state
        // surgery, not the store's API), so a green base arm is provably reading what the service
        // stores rather than a process-side shadow.
        perturbStoredVector: async (store, recordId) => {
          const prefix = prefixes.get(store);
          const space = embedders.get(store);
          if (prefix === undefined || space === undefined) {
            return false;
          }
          const stored = fake.datapoints.get(vertexVectorSearchVectorDatapointId(prefix, space, recordId));
          const exact = stored?.embeddingMetadata.exact;
          if (typeof exact !== "string") {
            return false;
          }
          const vector = JSON.parse(exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          stored!.embeddingMetadata.exact = JSON.stringify(vector);
          return true;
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
  }, 60_000);
});
