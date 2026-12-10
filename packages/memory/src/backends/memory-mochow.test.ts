import { describe, expect, it } from "vitest";

import { MochowMemoryStore, mochowSpaceDigest, mochowVectorRowId, type MochowTransport } from "./memory-mochow.js";
import { createFakeMochowTransport, type FakeMochowTransport } from "./memory-mochow-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * TWO EVIDENCE CLASSES IN ONE FILE:
 *
 *  1. Wiring tests against a canned recording client — the driver's PURE logic and request shapes.
 *  2. THE CONFORMANCE KIT against the in-process emulator (`memory-mochow-fake.ts`), earning
 *     `KIT-PASS(FAKE)`: driver logic against shapes transcribed from Baidu's published data-plane
 *     documentation, every one of which stays ASSUMED until `memory-mochow.live.test.ts` buys it
 *     against a real instance. There is no docker arm because there is no daemon.
 */

const DATABASE = "omega_smoke";
const PREFIX = "omega_memory";
const RECORDS_TABLE = `${PREFIX}_records`;
const VECTORS_TABLE = `${PREFIX}_vectors`;

/** A database provisioned the way this driver expects. `recordsVector` decides whether the records
 * table declares a FLOAT_VECTOR at all — the documented ambiguity the driver adapts to. */
function provisioned(vectorDimension = 32, recordsVector = false): FakeMochowTransport {
  return createFakeMochowTransport({
    database: DATABASE,
    tables: {
      [RECORDS_TABLE]: {
        fields: [
          { fieldName: "id", fieldType: "STRING", primaryKey: true },
          { fieldName: "seq", fieldType: "UINT64" },
          { fieldName: "scope", fieldType: "STRING" },
          { fieldName: "record", fieldType: "STRING" },
          ...(recordsVector ? [{ fieldName: "vector", fieldType: "FLOAT_VECTOR", dimension: 4 }] : [])
        ]
      },
      [VECTORS_TABLE]: {
        fields: [
          { fieldName: "id", fieldType: "STRING", primaryKey: true },
          { fieldName: "recordId", fieldType: "STRING" },
          { fieldName: "space", fieldType: "STRING" },
          { fieldName: "embedderId", fieldType: "STRING" },
          { fieldName: "exact", fieldType: "STRING" },
          { fieldName: "vector", fieldType: "FLOAT_VECTOR", dimension: vectorDimension }
        ]
      }
    }
  });
}

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

/** A canned client for wiring tests: answers by `METHOD path` substring, with defaults so `open()`
 * succeeds against an empty, correctly-provisioned database. */
function recordingClient(answers: Record<string, unknown> = {}, vectorDimension = 8): MochowTransport & { calls: Call[] } {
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
      if (path === "/v1/table?desc") {
        const table = String((body as { table?: unknown }).table);
        return {
          code: 0,
          msg: "Success",
          table: {
            schema: {
              fields:
                table === RECORDS_TABLE
                  ? [{ fieldName: "id", fieldType: "STRING", primaryKey: true }]
                  : [{ fieldName: "id", fieldType: "STRING", primaryKey: true }, { fieldName: "vector", fieldType: "FLOAT_VECTOR", dimension: vectorDimension }]
            }
          }
        };
      }
      if (path === "/v1/row?select") {
        return { code: 0, msg: "Success", rows: [], isTruncated: false };
      }
      if (path === "/v1/row?batchQuery") {
        return { code: 0, msg: "Success", rows: [] };
      }
      return { code: 0, msg: "Success" };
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

describe("mochowSpaceDigest / mochowVectorRowId", () => {
  it("produces a quote-free 16-hex token — the only value allowed into a filter literal", () => {
    const digest = mochowSpaceDigest("embedder-a");
    expect(digest).toMatch(/^[0-9a-f]{16}$/);
    expect(mochowSpaceDigest("embedder-b")).not.toBe(digest);
    expect(mochowVectorRowId("embedder-a", "mem_fixed_1")).toBe(`${digest}:mem_fixed_1`);
  });
});

describe("MochowMemoryStore.open", () => {
  it("describes both tables — the reachability check and the schema source in one pass", async () => {
    const client = recordingClient();
    await MochowMemoryStore.open({ client, database: DATABASE });
    expect(client.calls[0]).toMatchObject({ path: "/v1/table?desc", body: { table: RECORDS_TABLE } });
    expect(client.calls[1]).toMatchObject({ path: "/v1/table?desc", body: { table: VECTORS_TABLE } });
  });

  it("refuses a vectors table with no FLOAT_VECTOR field", async () => {
    const client = recordingClient({
      "/v1/table?desc": { code: 0, msg: "Success", table: { schema: { fields: [{ fieldName: "id", fieldType: "STRING", primaryKey: true }] } } }
    });
    await expect(MochowMemoryStore.open({ client, database: DATABASE })).rejects.toThrow(/has no FLOAT_VECTOR field/);
  });

  it("refuses a table that does not exist — this driver never creates one", async () => {
    const fake = createFakeMochowTransport({ database: DATABASE, tables: {} });
    await expect(MochowMemoryStore.open({ client: fake, database: DATABASE })).rejects.toThrow(/never creates one/);
  });

  it("refuses to open without a transport or credentials, and without a database", async () => {
    await expect(MochowMemoryStore.open({ database: DATABASE })).rejects.toThrow(/no localhost default/);
    await expect(MochowMemoryStore.open({ client: recordingClient(), database: "" })).rejects.toThrow(/database is required/);
  });
});

describe("MochowMemoryStore.putExact", () => {
  it("writes a FLAT row with the record as a STRING, and no placeholder when the table has no vector", async () => {
    const client = recordingClient();
    const store = await MochowMemoryStore.open({ client, database: DATABASE });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.path === "/v1/row?upsert")!;
    const body = upsert.body as { database: string; table: string; rows: Record<string, unknown>[] };
    expect(body.database).toBe(DATABASE);
    expect(body.table).toBe(RECORDS_TABLE);
    const row = body.rows[0]!;
    // Rows are FLAT objects, not wrapped in a `fields` key.
    expect(row.id).toBe(RECORD.id);
    expect(row.seq).toBe(1);
    expect(typeof row.record).toBe("string");
    expect(JSON.parse(row.record as string)).toEqual(RECORD);
    // The records table declared no FLOAT_VECTOR, so no placeholder fiction goes on the wire.
    expect(row.vector).toBeUndefined();
  });

  it("adds a unit placeholder when the records table DOES declare a vector field", async () => {
    const fake = provisioned(32, true);
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE });
    await store.putExact(RECORD);
    expect(fake.rows(RECORDS_TABLE).get(RECORD.id)!.vector).toEqual([1, 0, 0, 0]);
  });

  it("rejects a record over the documented 1 MiB STRING range, naming the record", async () => {
    const store = await MochowMemoryStore.open({ client: provisioned(), database: DATABASE });
    await expect(store.putExact({ ...RECORD, content: "x".repeat(1_100_000) })).rejects.toThrow(/exceeds the documented STRING limit/);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await MochowMemoryStore.open({ client, database: DATABASE });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.path === "/v1/row?upsert")
      .map((call) => (call.body as { rows: { seq: number }[] }).rows[0]!.seq);
    expect(seqs).toEqual([1, 1]);
  });
});

describe("MochowMemoryStore.list", () => {
  it("sorts by seq, because ?select walks in PRIMARY-KEY order", async () => {
    const store = await MochowMemoryStore.open({ client: provisioned(), database: DATABASE });
    await store.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await store.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("follows ?select's marker pagination past one page", async () => {
    const fake = provisioned();
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE });
    for (let i = 0; i < 250; i += 1) {
      await store.putExact({ ...RECORD, id: `mem_${String(i).padStart(4, "0")}` });
    }
    expect((await store.list()).length).toBe(250);
    expect(fake.calls.some((call) => call.path === "/v1/row?select" && (call.body as { marker?: unknown }).marker !== undefined)).toBe(true);
  }, 60_000);

  it("reads with STRONG consistency, because the documented default is EVENTUAL", async () => {
    const client = recordingClient();
    const store = await MochowMemoryStore.open({ client, database: DATABASE });
    await store.list();
    const select = client.calls.find((call) => call.path === "/v1/row?select")!;
    expect((select.body as { readConsistency: string }).readConsistency).toBe("STRONG");
  });

  it("delete removes the record and its vector row in THIS space, and reports existence honestly", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE, embedder });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(fake.rows(VECTORS_TABLE).size).toBe(0);
    expect(await store.delete(RECORD.id)).toBe(false);
  });

  it("re-learns seq at open, so a second store on the same tables preserves the order", async () => {
    const fake = provisioned();
    const first = await MochowMemoryStore.open({ client: fake, database: DATABASE });
    await first.putExact({ ...RECORD, id: "mem_b" });
    await first.putExact({ ...RECORD, id: "mem_a" });
    const second = await MochowMemoryStore.open({ client: fake, database: DATABASE });
    expect((await second.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });
});

describe("the four row shapes this API returns", () => {
  it("differ, and the emulator reproduces each — the hazard, made checkable", async () => {
    const fake = provisioned(32);
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE, embedder: createForgeEmbedder(32) });
    await store.putExact(RECORD);
    await store.indexVectors();
    const key = mochowVectorRowId(createForgeEmbedder(32).id!, RECORD.id);

    const point = (await fake.request("POST", "/v1/row?query", { database: DATABASE, table: VECTORS_TABLE, primaryKey: { id: key } })) as {
      row?: unknown;
      rows?: unknown;
    };
    // `?query` -> a single `row` OBJECT, and NO `rows`.
    expect(point.rows).toBeUndefined();
    expect((point.row as { id: string }).id).toBe(key);

    const batch = (await fake.request("POST", "/v1/row?batchQuery", {
      database: DATABASE,
      table: VECTORS_TABLE,
      keys: [{ primaryKey: { id: key } }]
    })) as { rows: Record<string, unknown>[] };
    // `?batchQuery` -> FLAT rows: the record's own fields are at the top level.
    expect(batch.rows[0]!.id).toBe(key);
    expect(batch.rows[0]!.row).toBeUndefined();

    const ann = (await fake.request("POST", "/v1/row?search", {
      database: DATABASE,
      table: VECTORS_TABLE,
      anns: { vectorField: "vector", vectorFloats: new Array<number>(32).fill(0.1), params: { ef: 100, limit: 5 } }
    })) as { rows: { row: Record<string, unknown>; distance: number; score: number }[] };
    // `?search` -> NESTED under `row`, with distance/score as siblings.
    expect(ann.rows[0]!.row.id).toBe(key);
    expect(typeof ann.rows[0]!.distance).toBe("number");

    const scan = (await fake.request("POST", "/v1/row?select", { database: DATABASE, table: VECTORS_TABLE, limit: 10 })) as {
      rows: Record<string, unknown>[];
      isTruncated: boolean;
    };
    // `?select` -> FLAT rows plus the pagination fields.
    expect(scan.rows[0]!.id).toBe(key);
    expect(scan.isTruncated).toBe(false);
  });
});

describe("MochowMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await MochowMemoryStore.open({ client: recordingClient(), database: DATABASE, embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the transport", async () => {
    const client = recordingClient({}, 16);
    const store = await MochowMemoryStore.open({ client, database: DATABASE, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted set down as the ?batchQuery key list in exact mode", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient(
      {
        "/v1/row?batchQuery": {
          code: 0,
          msg: "Success",
          rows: [{ id: mochowVectorRowId(embedder.id!, "a"), recordId: "a", embedderId: embedder.id, exact: "[1,0,0]" }]
        }
      },
      16
    );
    const store = await MochowMemoryStore.open({ client, database: DATABASE, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    const call = client.calls.find((entry) => entry.path === "/v1/row?batchQuery")!;
    const body = call.body as { keys: { primaryKey: { id: string } }[]; readConsistency: string };
    expect(body.keys.map((key) => key.primaryKey.id)).toEqual([mochowVectorRowId(embedder.id!, "a"), mochowVectorRowId(embedder.id!, "b")]);
    expect(body.readConsistency).toBe("STRONG");
  });

  it("ignores rows that are malformed, from another space, or outside the admitted set", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient(
      {
        "/v1/row?batchQuery": {
          code: 0,
          msg: "Success",
          rows: [
            { recordId: "a", embedderId: embedder.id, exact: "[0.12345678901234568,1]" },
            { recordId: "b", embedderId: embedder.id, exact: "not json" },
            { recordId: "c", embedderId: "someone-else", exact: "[1]" },
            // Never asked for: a backend that volunteered it must not reach the scorer.
            { recordId: "unadmitted", embedderId: embedder.id, exact: "[1]" }
          ]
        }
      },
      8
    );
    const store = await MochowMemoryStore.open({ client, database: DATABASE, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
  });

  it("uses ?search only in ann mode, with a quote-free digest filter and no invented topk key", async () => {
    const embedder = createForgeEmbedder(16);
    const exactClient = recordingClient({}, 16);
    const exactStore = await MochowMemoryStore.open({ client: exactClient, database: DATABASE, embedder });
    await exactStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    expect(exactClient.calls.some((call) => call.path === "/v1/row?search")).toBe(false);

    const annClient = recordingClient({ "/v1/row?search": { code: 0, msg: "Success", rows: [] } }, 16);
    const annStore = await MochowMemoryStore.open({
      client: annClient,
      database: DATABASE,
      embedder,
      retrievalMode: "ann",
      annLimit: 5
    });
    await annStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const anns = (annClient.calls.find((call) => call.path === "/v1/row?search")!.body as {
      anns: { params: Record<string, unknown>; filter: string; vectorFloats: number[] };
    }).anns;
    expect(anns.params).toEqual({ ef: 100, limit: 5 });
    // Only `ef` and `limit` are documented inside `params`; a `topk` key would be invented.
    expect(anns.params.topk).toBeUndefined();
    expect(anns.filter).toBe(`space = '${mochowSpaceDigest(embedder.id!)}'`);
    expect(anns.filter).not.toContain('"');
    expect(anns.vectorFloats.length).toBe(16);
  });

  it("ann mode survives the emulator, whose filter grammar refuses anything it cannot parse", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE, embedder, retrievalMode: "ann" });
    await store.putExact(RECORD);
    await store.indexVectors();
    const response = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id], scopes: ["agent"] });
    expect(response?.matches.map((match) => match.id)).toEqual([RECORD.id]);
    // The guard behind that pass: an expression outside the emulator's grammar is REFUSED, so
    // tenancy cannot fake-pass through a filter the fake silently ignored.
    await expect(
      fake.request("POST", "/v1/row?search", {
        database: DATABASE,
        table: VECTORS_TABLE,
        anns: { vectorField: "vector", vectorFloats: new Array<number>(32).fill(0), params: { limit: 1 }, filter: "space LIKE '%'" }
      })
    ).rejects.toThrow(/refused/);
  });
});

describe("MochowMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await MochowMemoryStore.open({ client: recordingClient(), database: DATABASE, embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const fake = provisioned(32);
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE, embedder: degrading });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect(fake.rows(VECTORS_TABLE).size).toBe(0);
  });

  it("writes the exact float64 vector as a STRING beside real native values, and re-embeds nothing on reopen", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const row = fake.rows(VECTORS_TABLE).get(mochowVectorRowId(embedder.id!, RECORD.id))!;
    expect(row.space).toBe(mochowSpaceDigest(embedder.id!));
    expect(row.embedderId).toBe(embedder.id);
    expect(JSON.parse(row.exact as string)).toEqual(row.vector);
    const second = await MochowMemoryStore.open({ client: fake, database: DATABASE, embedder });
    expect(await second.indexVectors()).toBe(0);
  });

  it("falls back to the placeholder for native values when the embedder's width differs", async () => {
    const embedder = createForgeEmbedder(4);
    const fake = provisioned(32);
    const store = await MochowMemoryStore.open({ client: fake, database: DATABASE, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const row = fake.rows(VECTORS_TABLE).get(mochowVectorRowId(embedder.id!, RECORD.id))!;
    expect(row.vector).toHaveLength(32);
    expect(JSON.parse(row.exact as string)).toHaveLength(4);
  });
});

describe("MochowMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await MochowMemoryStore.open({ client: recordingClient(), database: DATABASE });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

describe("MochowMemoryStore conformance (FAKE transport — KIT-PASS(FAKE), driver logic only)", () => {
  const EMBEDDER = createForgeEmbedder(32);

  it("meets the full bar against the emulator: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakeMochowTransport>();
    const report = await runMemoryStoreConformance(
      {
        name: "mochow-fake",
        legs: "options",
        create: async (legs, bundle) => {
          const fake = provisioned(32);
          const store = await MochowMemoryStore.open({ ...legs, client: fake, database: DATABASE });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        perturbStoredVector: async (store, recordId) => {
          const fake = fakes.get(store);
          const row = fake?.rows(VECTORS_TABLE).get(mochowVectorRowId(EMBEDDER.id ?? "unknown", recordId));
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
