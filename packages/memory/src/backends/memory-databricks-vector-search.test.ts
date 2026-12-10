import { describe, expect, it } from "vitest";

import {
  DATABRICKS_VECTOR_COLUMNS,
  DatabricksVectorSearchMemoryStore,
  databricksVectorId,
  decodeDatabricksFields,
  decodeDatabricksValue,
  type DatabricksVectorSearchTransport
} from "./memory-databricks-vector-search.js";
import { createFakeDatabricksTransport, type FakeDatabricksTransport } from "./memory-databricks-vector-search-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * TWO EVIDENCE CLASSES IN ONE FILE:
 *
 *  1. Wiring tests against a canned recording client — the driver's PURE logic and request shapes.
 *  2. THE CONFORMANCE KIT against the in-process emulator, earning `KIT-PASS(FAKE)`: driver logic
 *     against shapes transcribed from Databricks' published OpenAPI reference, every one of which
 *     stays ASSUMED until `memory-databricks-vector-search.live.test.ts` buys it against a real
 *     workspace. There is no docker arm because there is no daemon.
 */

const RECORDS_INDEX = "main.omega.memory_records";
const VECTORS_INDEX = "main.omega.memory_vectors";

function provisioned(vectorDimension = 32): FakeDatabricksTransport {
  return createFakeDatabricksTransport({
    indexes: {
      // The records index carries only a placeholder, so a width of 2 is the honest declaration.
      [RECORDS_INDEX]: { embeddingColumn: "embedding", embeddingDimension: 2 },
      [VECTORS_INDEX]: { embeddingColumn: "embedding", embeddingDimension: vectorDimension }
    }
  });
}

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

function recordingClient(answers: Record<string, unknown> = {}, vectorDimension = 8): DatabricksVectorSearchTransport & { calls: Call[] } {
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
      if (method === "GET" && path.includes("/indexes/")) {
        const name = decodeURIComponent(path.split("/indexes/")[1] ?? "");
        return {
          name,
          index_type: "DIRECT_ACCESS",
          primary_key: "id",
          direct_access_index_spec: {
            embedding_vector_columns: [{ name: "embedding", embedding_dimension: name === RECORDS_INDEX ? 2 : vectorDimension }]
          }
        };
      }
      if (path.endsWith("/scan")) {
        return { data: [] };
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
  createdAt: "2026-08-12T00:00:00.000Z",
  updatedAt: "2026-08-12T00:00:00.000Z"
};

describe("decodeDatabricksValue", () => {
  it("decodes every documented Value union member, including nested ones", () => {
    expect(decodeDatabricksValue({ string_value: "x" })).toBe("x");
    expect(decodeDatabricksValue({ number_value: 1.5 })).toBe(1.5);
    expect(decodeDatabricksValue({ bool_value: true })).toBe(true);
    expect(decodeDatabricksValue({ null_value: null })).toBe(null);
    // A vector column round-trips as a list_value of number_values, NOT a bare JSON array.
    expect(decodeDatabricksValue({ list_value: { values: [{ number_value: 0.1 }, { number_value: 0.2 }] } })).toEqual([0.1, 0.2]);
    expect(decodeDatabricksValue({ struct_value: { fields: [{ key: "a", value: { string_value: "b" } }] } })).toEqual({ a: "b" });
    // A bare value passes through, so a service that ever simplifies the shape still works.
    expect(decodeDatabricksValue("plain")).toBe("plain");
  });

  it("decodes a fields list into a plain object", () => {
    expect(decodeDatabricksFields([{ key: "id", value: { string_value: "a" } }, { key: "seq", value: { number_value: 3 } }])).toEqual({
      id: "a",
      seq: 3
    });
  });
});

describe("DatabricksVectorSearchMemoryStore.open", () => {
  it("reads both indexes — the reachability check and each embedding column and width", async () => {
    const client = recordingClient({}, 32);
    await DatabricksVectorSearchMemoryStore.open({ client, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX });
    expect(client.calls[0]).toMatchObject({ method: "GET", path: `/api/2.0/vector-search/indexes/${encodeURIComponent(RECORDS_INDEX)}` });
  });

  it("refuses a DELTA_SYNC index — this driver writes rows, and a delta-sync index is fed by a table", async () => {
    const client = recordingClient({
      "GET /api/2.0": { index_type: "DELTA_SYNC", direct_access_index_spec: {} }
    });
    await expect(
      DatabricksVectorSearchMemoryStore.open({ client, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX })
    ).rejects.toThrow(/DIRECT_ACCESS/);
  });

  it("refuses an index that declares no embedding_vector_columns", async () => {
    const client = recordingClient({ "GET /api/2.0": { index_type: "DIRECT_ACCESS", direct_access_index_spec: {} } });
    await expect(
      DatabricksVectorSearchMemoryStore.open({ client, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX })
    ).rejects.toThrow(/no embedding_vector_columns/);
  });

  it("refuses a name that is not a full three-part index name", async () => {
    await expect(
      DatabricksVectorSearchMemoryStore.open({ client: recordingClient(), recordsIndex: "memory_records", vectorsIndex: VECTORS_INDEX })
    ).rejects.toThrow(/three-part index name/);
  });

  it("refuses to open without a transport or workspace", async () => {
    await expect(
      DatabricksVectorSearchMemoryStore.open({ recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX })
    ).rejects.toThrow(/no localhost Databricks/);
  });
});

describe("DatabricksVectorSearchMemoryStore.putExact", () => {
  it("sends inputs_json as a JSON STRING, with the record as a string column", async () => {
    const client = recordingClient();
    const store = await DatabricksVectorSearchMemoryStore.open({ client, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.path.endsWith("/upsert-data"))!;
    const body = upsert.body as { inputs_json: unknown };
    // A JSON string, not an array — the documented type of this field.
    expect(typeof body.inputs_json).toBe("string");
    const rows = JSON.parse(body.inputs_json as string) as Record<string, unknown>[];
    expect(rows[0]!.id).toBe(RECORD.id);
    expect(rows[0]!.seq).toBe(1);
    expect(JSON.parse(rows[0]!.record as string)).toEqual(RECORD);
    // A direct-access index declares an embedding column, so every row must supply one.
    expect(rows[0]!.embedding).toEqual([1, 0]);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await DatabricksVectorSearchMemoryStore.open({ client, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.path.endsWith("/upsert-data"))
      .map((call) => (JSON.parse((call.body as { inputs_json: string }).inputs_json) as { seq: number }[])[0]!.seq);
    expect(seqs).toEqual([1, 1]);
  });
});

describe("DatabricksVectorSearchMemoryStore.list", () => {
  it("sorts by seq, because scan walks in PRIMARY-KEY order", async () => {
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: provisioned(),
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX
    });
    await store.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await store.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("decodes scan's protobuf-style Value unions rather than reading field.value directly", async () => {
    const fake = provisioned();
    const store = await DatabricksVectorSearchMemoryStore.open({ client: fake, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX });
    await store.putExact(RECORD);
    // The wire really does carry unions — this is what the driver has to decode.
    const raw = (await fake.request("POST", `/api/2.0/vector-search/indexes/${encodeURIComponent(RECORDS_INDEX)}/scan`, {
      num_results: 10
    })) as { data: { fields: { key: string; value: Record<string, unknown> }[] }[] };
    expect(raw.data[0]!.fields.find((field) => field.key === "id")!.value).toEqual({ string_value: RECORD.id });
    expect(raw.data[0]!.fields.find((field) => field.key === "embedding")!.value).toHaveProperty("list_value");
    expect((await store.list())[0]).toEqual(RECORD);
  });

  it("deletes with a DELETE and repeated primary_keys query parameters, never a POST body", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder
    });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    const call = fake.calls.find((entry) => entry.path.includes("/delete-data"))!;
    expect(call.method).toBe("DELETE");
    expect(new URLSearchParams(call.path.split("?")[1]).getAll("primary_keys")).toEqual([RECORD.id]);
    expect(call.body).toBeUndefined();
    expect(await store.list()).toEqual([]);
    expect(fake.rows(VECTORS_INDEX).size).toBe(0);
    expect(await store.delete(RECORD.id)).toBe(false);
  });

  it("re-learns seq at open, so a second store on the same indexes preserves the order", async () => {
    const fake = provisioned();
    const first = await DatabricksVectorSearchMemoryStore.open({ client: fake, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX });
    await first.putExact({ ...RECORD, id: "mem_b" });
    await first.putExact({ ...RECORD, id: "mem_a" });
    const second = await DatabricksVectorSearchMemoryStore.open({ client: fake, recordsIndex: RECORDS_INDEX, vectorsIndex: VECTORS_INDEX });
    expect((await second.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });
});

describe("DatabricksVectorSearchMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: recordingClient(),
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder: null
    });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the transport", async () => {
    const client = recordingClient({}, 16);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder: createForgeEmbedder(16)
    });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("serves only admitted ids in this embedder's space, from the scanned exact strings", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder
    });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, id: "mem_other" });
    await store.indexVectors();
    const response = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id], scopes: ["agent"] });
    // `mem_other` is stored but NOT admitted, so it must not reach the scorer.
    expect(response?.matches.map((match) => match.id)).toEqual([RECORD.id]);
  });

  it("reads query columns by MANIFEST NAME, so an appended score cannot shift the fields", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder,
      retrievalMode: "ann",
      annLimit: 5
    });
    await store.putExact(RECORD);
    await store.indexVectors();
    const response = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id], scopes: ["agent"] });
    expect(response?.matches.map((match) => match.id)).toEqual([RECORD.id]);
    const query = fake.calls.find((call) => call.path.endsWith("/query"))!;
    const body = query.body as { columns: string[]; num_results: number; query_type: string };
    expect(body.columns).toEqual([...DATABRICKS_VECTOR_COLUMNS]);
    expect(body.num_results).toBe(5);
    expect(body.query_type).toBe("ANN");
    // The emulator returns the manifest REVERSED with `score` appended; a positional reader would
    // have produced garbage here, so this passing is the name-lookup path being exercised.
    const raw = (await fake.request("POST", `/api/2.0/vector-search/indexes/${encodeURIComponent(VECTORS_INDEX)}/query`, {
      columns: [...DATABRICKS_VECTOR_COLUMNS],
      query_vector: await embedder.embed("supplier", "query"),
      num_results: 5
    })) as { manifest: { columns: { name: string }[] } };
    expect(raw.manifest.columns.map((column) => column.name)).not.toEqual([...DATABRICKS_VECTOR_COLUMNS]);
    expect(raw.manifest.columns[raw.manifest.columns.length - 1]!.name).toBe("score");
  });

  it("does not call query in exact mode", async () => {
    const fake = provisioned(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder: createForgeEmbedder(32)
    });
    await store.putExact(RECORD);
    await store.indexVectors();
    await store.vectorSearch({ text: "q", recordIds: [RECORD.id], scopes: ["agent"] });
    expect(fake.calls.some((call) => call.path.endsWith("/query"))).toBe(false);
  });
});

describe("DatabricksVectorSearchMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: recordingClient(),
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder: null
    });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const fake = provisioned(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder: degrading
    });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect(fake.rows(VECTORS_INDEX).size).toBe(0);
  });

  it("writes the exact float64 vector as a string beside real native values, and re-embeds nothing on reopen", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder
    });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const row = fake.rows(VECTORS_INDEX).get(databricksVectorId(embedder.id!, RECORD.id))!;
    expect(row.record_id).toBe(RECORD.id);
    expect(row.embedder_id).toBe(embedder.id);
    expect(JSON.parse(row.exact as string)).toEqual(row.embedding);
    const second = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder
    });
    expect(await second.indexVectors()).toBe(0);
  });

  it("falls back to the placeholder for native values when the embedder's width differs", async () => {
    const embedder = createForgeEmbedder(4);
    const fake = provisioned(32);
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: fake,
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX,
      embedder
    });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const row = fake.rows(VECTORS_INDEX).get(databricksVectorId(embedder.id!, RECORD.id))!;
    expect(row.embedding).toHaveLength(32);
    expect(JSON.parse(row.exact as string)).toHaveLength(4);
  });
});

describe("DatabricksVectorSearchMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await DatabricksVectorSearchMemoryStore.open({
      client: recordingClient(),
      recordsIndex: RECORDS_INDEX,
      vectorsIndex: VECTORS_INDEX
    });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

describe("DatabricksVectorSearchMemoryStore conformance (FAKE transport — KIT-PASS(FAKE), driver logic only)", () => {
  const EMBEDDER = createForgeEmbedder(32);

  it("meets the full bar against the emulator: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakeDatabricksTransport>();
    const report = await runMemoryStoreConformance(
      {
        name: "databricks-vector-search-fake",
        legs: "options",
        create: async (legs, bundle) => {
          const fake = provisioned(32);
          const store = await DatabricksVectorSearchMemoryStore.open({
            ...legs,
            client: fake,
            recordsIndex: RECORDS_INDEX,
            vectorsIndex: VECTORS_INDEX
          });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        perturbStoredVector: async (store, recordId) => {
          const fake = fakes.get(store);
          const row = fake?.rows(VECTORS_INDEX).get(databricksVectorId(EMBEDDER.id ?? "unknown", recordId));
          if (row === undefined || typeof row.exact !== "string") {
            return false;
          }
          const vector = JSON.parse(row.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          row.exact = JSON.stringify(vector);
          return true;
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
});
