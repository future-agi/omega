import { describe, expect, it } from "vitest";

import { QdrantMemoryStore, qdrantPointId, type QdrantHttpClient } from "./memory-qdrant.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the driver's PURE logic and WIRING, against a recording fake — deliberately NOT
 * the equivalence evidence, for the reason `memory-pgvector.test.ts` states in its header: a fake
 * returns whatever this file imagines Qdrant returns. The equivalence, durability and tenancy
 * claims are measured against a REAL Qdrant by `memory-qdrant.docker.test.ts` (the conformance
 * kit), which skips honestly when no daemon is reachable. The first live run already earned its
 * keep: a payload-only upsert that omits `vector` entirely is a 400 (`missing field \`vector\``) —
 * the accepted shape is the empty named-vector map `{}`, which no fake would have rejected.
 */

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

function recordingClient(answers: Record<string, unknown> = {}): QdrantHttpClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      for (const [needle, value] of Object.entries(answers)) {
        if (`${method} ${path}`.includes(needle)) {
          return typeof value === "function" ? (value as (call: Call) => unknown)({ method, path, body }) : value;
        }
      }
      // Default shapes so `open()` succeeds: collections absent, scrolls empty.
      if (path.endsWith("/exists")) {
        return { result: { exists: false } };
      }
      if (path.endsWith("/scroll")) {
        return { result: { points: [], next_page_offset: null } };
      }
      return { result: {} };
    }
  };
}

const RECORD: MemoryRecord = {
  id: "mem_fixed_1",
  scope: "agent",
  agentId: "agent-a",
  content: "supplier scheduling note",
  tags: ["ops"],
  importance: 0.5,
  createdAt: "2026-08-07T00:00:00.000Z",
  updatedAt: "2026-08-07T00:00:00.000Z"
};

describe("qdrantPointId", () => {
  it("is deterministic and UUID-shaped, because Qdrant refuses our record ids", () => {
    const id = qdrantPointId("mem_fixed_1");
    expect(id).toBe(qdrantPointId("mem_fixed_1"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(qdrantPointId("mem_fixed_2")).not.toBe(id);
  });
});

describe("QdrantMemoryStore collections", () => {
  it("creates a payload-only records collection and a sized vectors collection when a width is known", async () => {
    const client = recordingClient();
    await QdrantMemoryStore.open({ client, vectorDimensions: 32 });
    const creates = client.calls.filter((call) => call.method === "PUT" && /\/collections\/[^/]+$/.test(call.path));
    expect(creates.map((call) => call.path)).toEqual(["/collections/omega_memory_records", "/collections/omega_memory_vectors"]);
    expect(creates[0]?.body).toEqual({ vectors: {} });
    expect(creates[1]?.body).toEqual({ vectors: { size: 32, distance: "Cosine" } });
  });

  it("keeps the vectors collection payload-only without a width — no decorated ANN surface", async () => {
    const client = recordingClient();
    await QdrantMemoryStore.open({ client });
    const vectors = client.calls.find((call) => call.method === "PUT" && call.path === "/collections/omega_memory_vectors");
    expect(vectors?.body).toEqual({ vectors: {} });
  });

  it("prefixes both collections so tenants can share a server without sharing data", async () => {
    const client = recordingClient();
    await QdrantMemoryStore.open({ client, collectionPrefix: "tenant_a" });
    const paths = client.calls.map((call) => call.path);
    expect(paths).toContain("/collections/tenant_a_records/exists");
    expect(paths).toContain("/collections/tenant_a_vectors/exists");
  });
});

describe("QdrantMemoryStore.putExact", () => {
  it("stores the record as a JSON STRING under the empty named-vector map", async () => {
    const client = recordingClient();
    const store = await QdrantMemoryStore.open({ client });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.path.startsWith("/collections/omega_memory_records/points?"));
    expect(upsert).toBeDefined();
    const point = (upsert?.body as { points: Record<string, unknown>[] }).points[0]!;
    expect(point.id).toBe(qdrantPointId(RECORD.id));
    // The live-verified shape: `{}` is required, omission is a 400.
    expect(point.vector).toEqual({});
    const payload = point.payload as Record<string, unknown>;
    // A string, not a structure — a structured payload is the jsonb key-reorder trap over REST.
    expect(typeof payload.record).toBe("string");
    expect(JSON.parse(payload.record as string)).toEqual(RECORD);
    expect(payload.seq).toBe(1);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await QdrantMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const upserts = client.calls.filter((call) => call.path.startsWith("/collections/omega_memory_records/points?"));
    const seqs = upserts.map((call) => ((call.body as { points: { payload: { seq: number } }[] }).points[0]!.payload as { seq: number }).seq);
    expect(seqs).toEqual([1, 1]);
  });
});

describe("QdrantMemoryStore.list", () => {
  it("sorts by seq, because scroll order is a hash of the record id — noise, not insertion order", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      "records/points/scroll": {
        result: {
          points: [
            { id: qdrantPointId(later.id), payload: { id: later.id, seq: 2, record: JSON.stringify(later) } },
            { id: qdrantPointId(RECORD.id), payload: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }
          ],
          next_page_offset: null
        }
      }
    });
    const store = await QdrantMemoryStore.open({ client });
    const listed = await store.list();
    expect(listed.map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
  });
});

describe("QdrantMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await QdrantMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the server", async () => {
    const client = recordingClient();
    const store = await QdrantMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted ids down as has_id and the embedder space down as a payload match", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      "vectors/points/scroll": {
        result: {
          points: [{ id: qdrantPointId("a"), payload: { id: "a", embedder_id: embedder.id, exact: "[1,0,0]" } }],
          next_page_offset: null
        }
      }
    });
    const store = await QdrantMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    expect(response?.queryEmbedding.length).toBe(16);
    const scroll = client.calls.find((call) => call.path.includes("vectors/points/scroll") && call.body !== undefined)!;
    const filter = (scroll.body as { filter: { must: Record<string, unknown>[] } }).filter;
    expect(filter.must).toEqual([
      { key: "embedder_id", match: { value: embedder.id } },
      { has_id: [qdrantPointId("a"), qdrantPointId("b")] }
    ]);
  });

  it("parses the exact float64 STRING and ignores rows whose payload is malformed", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "vectors/points/scroll": {
        result: {
          points: [
            { id: "x", payload: { id: "a", exact: "[0.12345678901234568,1]" } },
            { id: "y", payload: { id: "b", exact: "not json" } },
            { id: "z", payload: { id: "c" } }
          ],
          next_page_offset: null
        }
      }
    });
    const store = await QdrantMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    // Full float64 precision survives the string; the malformed rows cost their candidates the
    // semantic term and nothing else, exactly as the seam's fail-soft contract requires.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
  });

  it("uses the ANN search endpoint only in ann mode, with the same two filters", async () => {
    const embedder = createForgeEmbedder(16);
    const exactClient = recordingClient();
    const exactStore = await QdrantMemoryStore.open({ client: exactClient, embedder, vectorDimensions: 16 });
    await exactStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    expect(exactClient.calls.some((call) => call.path.includes("/points/search"))).toBe(false);

    const annClient = recordingClient({ "vectors/points/search": { result: [] } });
    const annStore = await QdrantMemoryStore.open({
      client: annClient,
      embedder,
      vectorDimensions: 16,
      retrievalMode: "ann",
      annLimit: 5
    });
    await annStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const search = annClient.calls.find((call) => call.path.includes("/points/search"))!;
    const body = search.body as { limit: number; filter: { must: unknown[] }; with_vector: boolean };
    expect(body.limit).toBe(5);
    expect(body.filter.must).toHaveLength(2);
    // The native vector is float32 and never scored; only the payload's exact string is read.
    expect(body.with_vector).toBe(false);
  });
});

describe("QdrantMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await QdrantMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      "records/points/scroll": {
        result: {
          points: [{ id: qdrantPointId(RECORD.id), payload: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }],
          next_page_offset: null
        }
      }
    });
    const store = await QdrantMemoryStore.open({ client, embedder: degrading });
    expect(await store.indexVectors()).toBe(0);
    expect(client.calls.some((call) => call.path.startsWith("/collections/omega_memory_vectors/points?"))).toBe(false);
  });

  it("asks only for ids in ITS OWN embedder's space and writes the exact vector as a string", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "records/points/scroll": {
        result: {
          points: [{ id: qdrantPointId(RECORD.id), payload: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }],
          next_page_offset: null
        }
      }
    });
    const store = await QdrantMemoryStore.open({ client, embedder, vectorDimensions: 8 });
    expect(await store.indexVectors()).toBe(1);
    const spaceScroll = client.calls.find((call) => call.path.includes("vectors/points/scroll"))!;
    expect((spaceScroll.body as { filter: { must: unknown[] } }).filter.must).toEqual([
      { key: "embedder_id", match: { value: embedder.id } }
    ]);
    const upsert = client.calls.find((call) => call.path.startsWith("/collections/omega_memory_vectors/points?"))!;
    const point = (upsert.body as { points: Record<string, unknown>[] }).points[0]!;
    expect(Array.isArray(point.vector)).toBe(true);
    const payload = point.payload as Record<string, unknown>;
    expect(payload.embedder_id).toBe(embedder.id);
    expect(typeof payload.exact).toBe("string");
    expect(JSON.parse(payload.exact as string)).toEqual(point.vector);
  });
});

describe("QdrantMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await QdrantMemoryStore.open({ client: recordingClient(), vectorDimensions: 16 });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});
