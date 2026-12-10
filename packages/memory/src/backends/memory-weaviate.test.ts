import { describe, expect, it } from "vitest";

import { WeaviateMemoryStore, weaviateClassPrefix, weaviateObjectId, type WeaviateHttpClient } from "./memory-weaviate.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the driver's wiring, against a recording fake — NOT the equivalence evidence,
 * for the reason the other drivers' twins state. The real claims are measured by
 * `memory-weaviate.docker.test.ts` (the conformance kit against a live 1.27.1), which skips
 * honestly when no daemon answers. The API shapes asserted here — batch upsert (PUT refuses id
 * replacement), GraphQL `And(Equal, ContainsAny)`, the silent first-letter capitalization of
 * class names — were each verified against the live daemon first.
 */

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

function recordingClient(answers: Record<string, unknown> = {}): WeaviateHttpClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async request(method: string, path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, ...(body !== undefined ? { body } : {}) });
      for (const [needle, value] of Object.entries(answers)) {
        if (`${method} ${path} ${JSON.stringify(body ?? "")}`.includes(needle)) {
          if (value instanceof Error) {
            throw value;
          }
          return value;
        }
      }
      if (method === "GET" && path.startsWith("/schema/")) {
        throw new Error(`weaviate GET ${path} -> 404: class not found`);
      }
      if (path === "/graphql") {
        return { data: { Get: {} } };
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

/** GraphQL rows for a records-class page: one full page ender (short page) with these rows. */
function recordsPage(className: string, rows: { document: string; seq: number; recordId?: string }[]): unknown {
  return { data: { Get: { [className]: rows } } };
}

describe("weaviateClassPrefix", () => {
  it("capitalizes the first letter exactly as the server silently would", () => {
    expect(weaviateClassPrefix("kit_123")).toBe("Kit_123");
    expect(weaviateClassPrefix("Tenant")).toBe("Tenant");
  });

  it("refuses characters the server would reject rather than transforming them", () => {
    expect(() => weaviateClassPrefix("kit-123")).toThrow(/must match/);
    expect(() => weaviateClassPrefix("1kit")).toThrow(/must match/);
    expect(() => weaviateClassPrefix("")).toThrow(/must match/);
  });
});

describe("WeaviateMemoryStore.search record reads", () => {
  it("ANN search still loads every record page on every call, even with limit and annLimit 1", async () => {
    const records = Array.from({ length: 201 }, (_, i) => ({ ...RECORD, id: `record-${i}` }));
    const client = recordingClient();
    const request = client.request.bind(client);
    client.request = async (method, path, body) => {
      const fallback = await request(method, path, body);
      const query = (body as { query?: string } | undefined)?.query ?? "";
      if (!query.includes("TestRecords(")) return fallback;
      const offset = Number(/offset: (\d+)/.exec(query)?.[1]);
      return recordsPage("TestRecords", records.slice(offset, offset + 200).map((record, i) => ({ document: JSON.stringify(record), recordId: record.id, seq: offset + i })));
    };
    const store = await WeaviateMemoryStore.open({ client, classPrefix: "Test", embedder: createForgeEmbedder(16), retrievalMode: "ann", annLimit: 1 });
    client.calls.length = 0;
    for (let i = 0; i < 2; i += 1) {
      await store.search({ text: "supplier", scopes: ["agent"], agentId: "agent-a", limit: 1, retrieval: { mode: "hybrid" } });
    }
    const queries = client.calls.filter((call) => call.path === "/graphql").map((call) => (call.body as { query: string }).query);
    expect(queries.filter((query) => query.includes("TestRecords(")).map((query) => Number(/offset: (\d+)/.exec(query)?.[1]))).toEqual([0, 200, 0, 200]);
    expect(queries.filter((query) => query.includes("nearVector"))).toHaveLength(2);
  });
});

describe("WeaviateMemoryStore.open", () => {
  it("creates both classes with vectorizer none when absent", async () => {
    const client = recordingClient();
    await WeaviateMemoryStore.open({ client, classPrefix: "tenant_a" });
    const creates = client.calls.filter((call) => call.method === "POST" && call.path === "/schema");
    expect(creates.map((call) => (call.body as { class: string }).class)).toEqual(["Tenant_aRecords", "Tenant_aVectors"]);
    for (const call of creates) {
      expect((call.body as { vectorizer: string }).vectorizer).toBe("none");
    }
  });

  it("skips creation for a class the server already has", async () => {
    const client = recordingClient({ "GET /schema/OmegaMemoryRecords": {}, "GET /schema/OmegaMemoryVectors": {} });
    await WeaviateMemoryStore.open({ client });
    expect(client.calls.some((call) => call.method === "POST" && call.path === "/schema")).toBe(false);
  });
});

describe("WeaviateMemoryStore.putExact", () => {
  it("batch-upserts the record as the document string under the folded object id", async () => {
    const client = recordingClient();
    const store = await WeaviateMemoryStore.open({ client });
    await store.putExact(RECORD);
    const batch = client.calls.find((call) => call.path === "/batch/objects");
    const object = (batch?.body as { objects: Record<string, unknown>[] }).objects[0]!;
    expect(object.class).toBe("OmegaMemoryRecords");
    expect(object.id).toBe(weaviateObjectId(RECORD.id));
    const properties = object.properties as { recordId: string; document: string; seq: number };
    expect(properties.recordId).toBe(RECORD.id);
    expect(properties.document).toBe(JSON.stringify(RECORD));
    expect(properties.seq).toBe(1);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await WeaviateMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.path === "/batch/objects")
      .map((call) => ((call.body as { objects: { properties: { seq: number } }[] }).objects[0]!).properties.seq);
    expect(seqs).toEqual([1, 1]);
  });
});

describe("WeaviateMemoryStore.list", () => {
  it("sorts by seq — the paginated read is recordId-ordered, which is not insertion order", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      OmegaMemoryRecords: recordsPage("OmegaMemoryRecords", [
        { document: JSON.stringify(later), seq: 2 },
        { document: JSON.stringify(RECORD), seq: 1 }
      ])
    });
    const store = await WeaviateMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
  });

  it("surfaces GraphQL errors rather than reading them as an empty corpus", async () => {
    const client = recordingClient();
    const store = await WeaviateMemoryStore.open({ client });
    client.calls.length = 0;
    const failing = recordingClient({ "POST /graphql": { errors: [{ message: "cannot query field" }] } });
    const broken = await WeaviateMemoryStore.open({
      client: failing,
      classPrefix: "OmegaMemory"
    }).catch((error) => error as Error);
    expect(String(broken)).toMatch(/cannot query field/);
    void store;
  });
});

describe("WeaviateMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await WeaviateMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the server", async () => {
    const client = recordingClient();
    const store = await WeaviateMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted ids AND the embedder space down as And(Equal, ContainsAny)", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      ContainsAny: { data: { Get: { OmegaMemoryVectors: [{ recordId: "a", exact: "[0.12345678901234568,1]" }] } } }
    });
    const store = await WeaviateMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    // Full float64 precision survives the text property.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
    const query = client.calls.find((call) => call.path === "/graphql" && JSON.stringify(call.body).includes("ContainsAny"))!;
    const text = (query.body as { query: string }).query;
    expect(text).toContain(`operator: Equal, valueText: ${JSON.stringify(embedder.id)}`);
    expect(text).toContain('operator: ContainsAny, valueText: ["a", "b"]');
  });

  it("drops malformed exact values without failing the leg", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      ContainsAny: {
        data: {
          Get: {
            OmegaMemoryVectors: [
              { recordId: "a", exact: "[1,2]" },
              { recordId: "b", exact: "not json" },
              { recordId: "c", exact: '["strings"]' }
            ]
          }
        }
      }
    });
    const store = await WeaviateMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 2] }]);
  });
});

describe("WeaviateMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await WeaviateMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      OmegaMemoryRecords: recordsPage("OmegaMemoryRecords", [{ document: JSON.stringify(RECORD), seq: 1 }])
    });
    const store = await WeaviateMemoryStore.open({ client, embedder: degrading });
    expect(await store.indexVectors()).toBe(0);
    const vectorWrites = client.calls.filter(
      (call) => call.path === "/batch/objects" && JSON.stringify(call.body).includes("Vectors")
    );
    expect(vectorWrites).toEqual([]);
  });

  it("writes the native float32 vector for ANN plus the exact float64 text, in its own space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      OmegaMemoryRecords: recordsPage("OmegaMemoryRecords", [{ document: JSON.stringify(RECORD), seq: 1 }])
    });
    const store = await WeaviateMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(1);
    const write = client.calls.find((call) => call.path === "/batch/objects" && JSON.stringify(call.body).includes("Vectors"))!;
    const object = (write.body as { objects: Record<string, unknown>[] }).objects[0]!;
    expect(object.class).toBe("OmegaMemoryVectors");
    expect(object.id).toBe(weaviateObjectId(`${embedder.id}\u0000${RECORD.id}`));
    const properties = object.properties as { recordId: string; exact: string; embedderId: string };
    expect(properties.recordId).toBe(RECORD.id);
    expect(JSON.parse(properties.exact)).toEqual(object.vector);
    expect(properties.embedderId).toBe(embedder.id);
  });
});

describe("WeaviateMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await WeaviateMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});
