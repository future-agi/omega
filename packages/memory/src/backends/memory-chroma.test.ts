import { describe, expect, it } from "vitest";

import { ChromaMemoryStore, type ChromaHttpClient } from "./memory-chroma.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the driver's wiring, against a recording fake — NOT the equivalence evidence,
 * for the reason the pgvector and Qdrant twins state: a fake returns what this file imagines
 * Chroma returns. The real claims are measured by `memory-chroma.docker.test.ts` (the conformance
 * kit against a live 1.0.15), which skips honestly when no daemon answers. The API shapes asserted
 * here — `get`/`query` accepting `ids` and `where` together, `update` with documents only, the
 * collection UUID from `get_or_create` — were each verified against the live daemon first.
 */

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

function recordingClient(answers: Record<string, unknown> = {}): ChromaHttpClient & { calls: Call[] } {
  const calls: Call[] = [];
  let collections = 0;
  return {
    calls,
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      for (const [needle, value] of Object.entries(answers)) {
        if (`${method} ${path} ${JSON.stringify(body ?? "")}`.includes(needle)) {
          return value;
        }
      }
      if (path === "/collections") {
        collections += 1;
        return { id: `col-${collections}`, name: (body as { name?: string })?.name };
      }
      if (path.endsWith("/get")) {
        return { ids: [] };
      }
      return {};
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

describe("ChromaMemoryStore collections", () => {
  it("resolves both collections via get_or_create with a cosine ANN space", async () => {
    const client = recordingClient();
    await ChromaMemoryStore.open({ client, collectionPrefix: "tenant_a" });
    const creates = client.calls.filter((call) => call.path === "/collections");
    expect(creates.map((call) => (call.body as { name: string }).name)).toEqual(["tenant_a_records", "tenant_a_vectors"]);
    for (const call of creates) {
      const body = call.body as { get_or_create: boolean; configuration: { hnsw: { space: string } } };
      expect(body.get_or_create).toBe(true);
      // Chroma defaults to l2; the in-process leg is cosine. The metric only orders ANN candidates
      // — scores come from the exact document — but a wrong-metric index returns the wrong slice.
      expect(body.configuration.hnsw.space).toBe("cosine");
    }
  });

  it("refuses to open when the server answers without a collection id", async () => {
    const client = recordingClient({ "POST /collections": {} });
    await expect(ChromaMemoryStore.open({ client })).rejects.toThrow(/no collection id/);
  });
});

describe("ChromaMemoryStore.search record reads", () => {
  it("ANN search still loads every record page on every call, even with limit and annLimit 1", async () => {
    const records = Array.from({ length: 257 }, (_, i) => ({ ...RECORD, id: `record-${i}` }));
    const client = recordingClient();
    const request = client.request.bind(client);
    client.request = async (method, path, body) => {
      const fallback = await request(method, path, body);
      if (path !== "/collections/col-1/get") return fallback;
      const offset = (body as { offset: number }).offset;
      const page = records.slice(offset, offset + 256);
      return { ids: page.map((r) => r.id), documents: page.map((r) => JSON.stringify(r)), metadatas: page.map((_, i) => ({ seq: offset + i })) };
    };
    const store = await ChromaMemoryStore.open({ client, embedder: createForgeEmbedder(16), retrievalMode: "ann", annLimit: 1 });
    client.calls.length = 0;
    for (let i = 0; i < 2; i += 1) {
      await store.search({ text: "supplier", scopes: ["agent"], agentId: "agent-a", limit: 1, retrieval: { mode: "hybrid" } });
    }
    const reads = client.calls.filter((call) => call.path === "/collections/col-1/get");
    expect(reads.map((call) => (call.body as { offset: number }).offset)).toEqual([0, 256, 0, 256]);
    expect(client.calls.filter((call) => call.path.endsWith("/query"))).toHaveLength(2);
  });
});

describe("ChromaMemoryStore.putExact", () => {
  it("stores the record as the DOCUMENT string with a dummy [0] embedding and a seq", async () => {
    const client = recordingClient();
    const store = await ChromaMemoryStore.open({ client });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.path === "/collections/col-1/upsert");
    expect(upsert).toBeDefined();
    const body = upsert?.body as { ids: string[]; embeddings: number[][]; documents: string[]; metadatas: Record<string, unknown>[] };
    // Chroma takes arbitrary string ids, so the record id is used directly — no hash mapping.
    expect(body.ids).toEqual([RECORD.id]);
    expect(body.embeddings).toEqual([[0]]);
    expect(JSON.parse(body.documents[0]!)).toEqual(RECORD);
    expect(body.metadatas[0]).toEqual({ seq: 1, scope: "agent" });
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await ChromaMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.path === "/collections/col-1/upsert")
      .map((call) => (call.body as { metadatas: { seq: number }[] }).metadatas[0]!.seq);
    expect(seqs).toEqual([1, 1]);
  });
});

describe("ChromaMemoryStore.list", () => {
  it("sorts by seq — the server's get order is not insertion order", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      "col-1/get": {
        ids: [later.id, RECORD.id],
        documents: [JSON.stringify(later), JSON.stringify(RECORD)],
        metadatas: [{ seq: 2 }, { seq: 1 }]
      }
    });
    const store = await ChromaMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
  });
});

describe("ChromaMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await ChromaMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the server", async () => {
    const client = recordingClient();
    const store = await ChromaMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted ids AND the embedder space down on get in exact mode", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      '"ids":["a","b"]': { ids: ["a"], documents: ["[0.12345678901234568,1]"] }
    });
    const store = await ChromaMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    // Full float64 precision survives the document string.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
    const get = client.calls.find((call) => call.path === "/collections/col-2/get" && call.body !== undefined)!;
    const body = get.body as { ids: string[]; where: Record<string, unknown> };
    expect(body.ids).toEqual(["a", "b"]);
    expect(body.where).toEqual({ embedder_id: embedder.id });
  });

  it("uses query with n_results and the same two filters in ann mode, and never includes embeddings", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      "col-2/query": { ids: [["a"]], documents: [["[1,0]"]] }
    });
    const store = await ChromaMemoryStore.open({ client, embedder, retrievalMode: "ann", annLimit: 7 });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0] }]);
    const query = client.calls.find((call) => call.path === "/collections/col-2/query")!;
    const body = query.body as { n_results: number; ids: string[]; where: Record<string, unknown>; include: string[] };
    expect(body.n_results).toBe(7);
    expect(body.ids).toEqual(["a", "b"]);
    expect(body.where).toEqual({ embedder_id: embedder.id });
    // Chroma's stored embeddings are float32 — the ANN index, never the score input.
    expect(body.include).toEqual(["documents"]);
  });

  it("drops malformed documents without failing the leg", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "col-2/get": { ids: ["a", "b", "c"], documents: ["[1,2]", "not json", null] }
    });
    const store = await ChromaMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 2] }]);
  });
});

describe("ChromaMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await ChromaMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      "col-1/get": { ids: [RECORD.id], documents: [JSON.stringify(RECORD)], metadatas: [{ seq: 1 }] }
    });
    const store = await ChromaMemoryStore.open({ client, embedder: degrading });
    expect(await store.indexVectors()).toBe(0);
    expect(client.calls.some((call) => call.path === "/collections/col-2/upsert")).toBe(false);
  });

  it("writes native embeddings for ANN plus the exact float64 document, in its own space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "col-1/get": { ids: [RECORD.id], documents: [JSON.stringify(RECORD)], metadatas: [{ seq: 1 }] }
    });
    const store = await ChromaMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(1);
    const spaceGet = client.calls.find((call) => call.path === "/collections/col-2/get")!;
    expect((spaceGet.body as { where: Record<string, unknown> }).where).toEqual({ embedder_id: embedder.id });
    const upsert = client.calls.find((call) => call.path === "/collections/col-2/upsert")!;
    const body = upsert.body as { ids: string[]; embeddings: number[][]; documents: string[]; metadatas: Record<string, unknown>[] };
    expect(body.ids).toEqual([RECORD.id]);
    expect(JSON.parse(body.documents[0]!)).toEqual(body.embeddings[0]);
    expect(body.metadatas[0]).toEqual({ embedder_id: embedder.id });
  });
});

describe("ChromaMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await ChromaMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});
