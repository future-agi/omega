import { describe, expect, it } from "vitest";

import { createMilvusFetchClient, MilvusMemoryStore, VARCHAR_MAX, type MilvusHttpClient } from "./memory-milvus.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the driver's PURE logic and WIRING, against an in-memory fake of the REST v2
 * surface, following `memory-qdrant.test.ts`. They are NOT the equivalence evidence: a fake answers
 * what this file imagines Milvus answers. The equivalence, durability and tenancy claims are
 * measured against a real server by `memory-milvus.docker.test.ts`, which skips when none answers.
 *
 * The fake understands only the filter shapes the driver writes (`seq` windows, `id in [...]`,
 * `embedder_id == "…" and id in [...]`), so a driver change that writes a new shape fails here loudly.
 */

type Row = Record<string, unknown>;

interface Call {
  readonly path: string;
  readonly body: Record<string, unknown>;
}

function parseIdList(text: string): string[] {
  return JSON.parse(text) as string[];
}

function matches(row: Row, filter: string): boolean {
  const window = /^seq >= (\d+) and seq < (\d+)$/.exec(filter);
  if (window) return Number(row.seq) >= Number(window[1]) && Number(row.seq) < Number(window[2]);
  const floor = /^seq >= (\d+)$/.exec(filter);
  if (floor) return Number(row.seq) >= Number(floor[1]);
  const vectors = /^embedder_id == "((?:[^"\\]|\\.)*)" and id in (\[.*\])$/.exec(filter);
  if (vectors) return row.embedder_id === vectors[1]!.replace(/\\"/g, '"') && parseIdList(vectors[2]!).includes(String(row.id));
  const ids = /^id in (\[.*\])$/.exec(filter);
  if (ids) return parseIdList(ids[1]!).includes(String(row.id));
  throw new Error(`fake milvus: unexpected filter ${filter}`);
}

/** A fake server. `seqAsString` returns Int64 the way Milvus may for large values. */
function fakeMilvus(options: { seqAsString?: boolean; loadAfterPolls?: number; neverLoads?: boolean } = {}) {
  const collections = new Map<string, Map<string, Row>>();
  const loaded = new Set<string>();
  const polls = new Map<string, number>();
  const calls: Call[] = [];
  const client: MilvusHttpClient = {
    async request(path: string, raw: unknown): Promise<unknown> {
      const body = (raw ?? {}) as Record<string, unknown>;
      calls.push({ path, body });
      const name = String(body.collectionName ?? "");
      switch (path) {
        case "/collections/list":
          return { code: 0, data: [...collections.keys()] };
        case "/collections/create":
          collections.set(name, new Map());
          return { code: 0, data: {} };
        case "/indexes/create":
          return { code: 0, data: {} };
        case "/collections/get_load_state": {
          const count = (polls.get(name) ?? 0) + 1;
          polls.set(name, count);
          const ready = loaded.has(name) && !options.neverLoads && count > (options.loadAfterPolls ?? 0);
          return { code: 0, data: { loadState: ready ? "LoadStateLoaded" : "LoadStateLoading" } };
        }
        case "/collections/load":
          loaded.add(name);
          return { code: 0, data: {} };
        case "/entities/upsert":
          for (const row of body.data as Row[]) collections.get(name)!.set(String(row.id), { ...row });
          return { code: 0, data: { upsertCount: (body.data as Row[]).length } };
        case "/entities/delete":
          for (const [id, row] of collections.get(name)!) if (matches(row, String(body.filter))) collections.get(name)!.delete(id);
          return { code: 0, data: {} };
        case "/entities/query": {
          const fields = body.outputFields as string[];
          const rows = [...collections.get(name)!.values()]
            .filter((row) => matches(row, String(body.filter)))
            .reverse() // Milvus promises no order; the driver must restore it from `seq`.
            .slice(0, Number(body.limit))
            .map((row) => Object.fromEntries(fields.map((field) => [field, field === "seq" && options.seqAsString ? String(row.seq) : row[field]])));
          return { code: 0, data: rows };
        }
        case "/collections/drop":
          collections.delete(name);
          return { code: 0, data: {} };
        default:
          throw new Error(`fake milvus: unexpected path ${path}`);
      }
    }
  };
  return { client, calls, collections };
}

function record(id: string, content: string, overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id, scope: "agent", agentId: "agent-a", content, tags: ["ops"], importance: 0.5,
    createdAt: "2026-08-07T00:00:00.000Z", updatedAt: "2026-08-07T00:00:00.000Z", ...overrides
  };
}

describe("MilvusMemoryStore collections", () => {
  it("creates, explicitly indexes and loads both collections, each with the 2-dim placeholder vector", async () => {
    const { client, calls } = fakeMilvus({ loadAfterPolls: 1 });
    await MilvusMemoryStore.open({ client, collectionPrefix: "t" });
    const creates = calls.filter((call) => call.path === "/collections/create");
    expect(creates.map((call) => call.body.collectionName)).toEqual(["t_records", "t_vectors"]);
    const fields = (creates[0]!.body.schema as { fields: Row[] }).fields;
    expect(fields.at(-1)).toEqual({ fieldName: "vector", dataType: "FloatVector", elementTypeParams: { dim: 2 } });
    expect(fields.find((field) => field.fieldName === "record")).toMatchObject({ elementTypeParams: { max_length: VARCHAR_MAX } });
    expect(calls.filter((call) => call.path === "/indexes/create")).toHaveLength(2);
    expect(calls.filter((call) => call.path === "/collections/load")).toHaveLength(2);
  });

  it("does not recreate collections a second open finds, and every query demands Strong consistency", async () => {
    const fake = fakeMilvus();
    await MilvusMemoryStore.open({ client: fake.client });
    fake.calls.length = 0;
    await MilvusMemoryStore.open({ client: fake.client });
    expect(fake.calls.some((call) => call.path === "/collections/create")).toBe(false);
    const queries = fake.calls.filter((call) => call.path === "/entities/query");
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every((call) => call.body.consistencyLevel === "Strong")).toBe(true);
  });

  it("throws when a collection never reaches LoadStateLoaded within loadTimeoutMs", async () => {
    const { client } = fakeMilvus({ neverLoads: true });
    await expect(MilvusMemoryStore.open({ client, loadTimeoutMs: 1 })).rejects.toThrow(/did not reach LoadStateLoaded/);
  });
});

describe("MilvusMemoryStore records", () => {
  it("round-trips records byte-for-byte in insertion order although the server returns them reversed", async () => {
    const { client } = fakeMilvus({ seqAsString: true });
    const store = await MilvusMemoryStore.open({ client });
    const records = [record("mem_1", "first"), record("mem_2", "second"), record("mem_3", "third", { scope: "global" })];
    for (const item of records) await store.putExact(item);
    expect(await store.list()).toEqual(records);
    expect((await store.list("global")).map((item) => item.id)).toEqual(["mem_3"]);
  });

  it("upserts a replaced record into its old seq, keeping one row and its position", async () => {
    const { client, collections } = fakeMilvus();
    const store = await MilvusMemoryStore.open({ client });
    await store.putExact(record("mem_1", "first"));
    await store.putExact(record("mem_2", "second"));
    await store.putExact(record("mem_1", "first, edited"));
    expect(collections.get("omega_memory_records")!.size).toBe(2);
    expect((await store.list()).map((item) => item.content)).toEqual(["first, edited", "second"]);
  });

  it("re-learns seq on reopen so a new record sorts after the old ones", async () => {
    const fake = fakeMilvus({ seqAsString: true });
    const first = await MilvusMemoryStore.open({ client: fake.client });
    await first.putExact(record("mem_a", "a"));
    await first.putExact(record("mem_b", "b"));
    const reopened = await MilvusMemoryStore.open({ client: fake.client });
    await reopened.putExact(record("mem_0", "c"));
    expect((await reopened.list()).map((item) => item.id)).toEqual(["mem_a", "mem_b", "mem_0"]);
  });

  it("refuses a record over the VarChar ceiling instead of truncating it", async () => {
    const { client } = fakeMilvus();
    const store = await MilvusMemoryStore.open({ client });
    await expect(store.putExact(record("mem_big", "x".repeat(VARCHAR_MAX)))).rejects.toThrow(/over the VarChar ceiling/);
    expect(await store.list()).toEqual([]);
  });

  it("deletes from both collections with a quoted id and reports whether the record existed", async () => {
    const { client, calls } = fakeMilvus();
    const store = await MilvusMemoryStore.open({ client });
    await store.putExact(record('mem_"q"', "quoted"));
    expect(await store.delete('mem_"q"')).toBe(true);
    const deletes = calls.filter((call) => call.path === "/entities/delete");
    expect(deletes.map((call) => call.body.collectionName)).toEqual(["omega_memory_records", "omega_memory_vectors"]);
    expect(deletes[0]!.body.filter).toBe('id in ["mem_\\"q\\""]');
    expect(await store.list()).toEqual([]);
    expect(await store.delete("mem_missing")).toBe(false);
  });

  it("search ranks with the shared law over the loaded records", async () => {
    const { client } = fakeMilvus();
    const store = await MilvusMemoryStore.open({ client });
    await store.putExact(record("mem_1", "supplier scheduling note"));
    await store.putExact(record("mem_2", "unrelated lunch order"));
    const results = await store.search({ text: "supplier scheduling", scopes: ["agent"], agentId: "agent-a", limit: 5 });
    expect(results[0]?.record.id).toBe("mem_1");
  });
});

describe("MilvusMemoryStore vectors", () => {
  it("indexes exact vectors once per embedder and serves them for the admitted ids only", async () => {
    const { client, calls } = fakeMilvus();
    const embedder = createForgeEmbedder(8);
    const store = await MilvusMemoryStore.open({ client, embedder });
    await store.putExact(record("mem_1", "alpha"));
    await store.putExact(record("mem_2", "beta"));
    expect(await store.indexVectors()).toBe(2);
    expect(await store.indexVectors()).toBe(0);
    const response = await store.vectorSearch({ text: "alpha", recordIds: ["mem_2"] } as Parameters<MilvusMemoryStore["vectorSearch"]>[0]);
    expect(response?.matches.map((match) => match.id)).toEqual(["mem_2"]);
    expect(response?.matches[0]?.vector).toHaveLength(8);
    const vectorQuery = calls.filter((call) => call.path === "/entities/query" && String(call.body.filter).startsWith("embedder_id"));
    expect(vectorQuery.at(-1)?.body.filter).toContain('id in ["mem_2"]');
  });

  it("declines the vector leg without an embedder or without admitted ids", async () => {
    const { client } = fakeMilvus();
    const plain = await MilvusMemoryStore.open({ client });
    expect(await plain.indexVectors()).toBe(0);
    expect(await plain.vectorSearch({ text: "x", recordIds: ["mem_1"] } as Parameters<MilvusMemoryStore["vectorSearch"]>[0])).toBeUndefined();
    const withEmbedder = await MilvusMemoryStore.open({ client, embedder: createForgeEmbedder(8) });
    expect(await withEmbedder.vectorSearch({ text: "x", recordIds: [] } as Parameters<MilvusMemoryStore["vectorSearch"]>[0])).toBeUndefined();
  });
});

describe("createMilvusFetchClient", () => {
  function recordingFetch(status: number, payload: unknown) {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify(payload), { status });
    }) as unknown as typeof fetch;
    return { seen, fetchImpl };
  }

  it("POSTs JSON to <url>/v2/vectordb<path> with the bearer token", async () => {
    const { seen, fetchImpl } = recordingFetch(200, { code: 0, data: ["c"] });
    const client = createMilvusFetchClient({ url: "http://milvus.test/", token: "tkn", fetch: fetchImpl });
    expect(await client.request("/collections/list", {})).toEqual({ code: 0, data: ["c"] });
    expect(seen[0]!.url).toBe("http://milvus.test/v2/vectordb/collections/list");
    expect(seen[0]!.init.method).toBe("POST");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tkn");
  });

  it("treats a non-zero code on HTTP 200 as a failure, and so is any non-2xx status", async () => {
    const appError = recordingFetch(200, { code: 1100, message: "schema does not contain vector field" });
    await expect(createMilvusFetchClient({ fetch: appError.fetchImpl }).request("/collections/create", {}))
      .rejects.toThrow(/code 1100: schema does not contain vector field/);
    const httpError = recordingFetch(503, { message: "down" });
    await expect(createMilvusFetchClient({ fetch: httpError.fetchImpl }).request("/collections/list", {}))
      .rejects.toThrow(/-> 503/);
  });
});
