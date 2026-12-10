import { describe, expect, it } from "vitest";

import { TurbopufferMemoryStore, turbopufferVectorNamespace, type TurbopufferTransport } from "./memory-turbopuffer.js";
import { createFakeTurbopufferTransport, type FakeTurbopufferTransport } from "./memory-turbopuffer-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * TWO EVIDENCE CLASSES IN ONE FILE, each named for what it is:
 *
 *  1. Wiring tests against a canned recording client — the driver's PURE logic and request shapes,
 *     deliberately NOT equivalence evidence (a canned client returns whatever this file imagines).
 *  2. THE CONFORMANCE KIT against the in-process emulator (`memory-turbopuffer-fake.ts`) — the full
 *     bar (byte-identity, falsifiers red, canary firing, clamp held), which for a SaaS-only backend
 *     is the strongest evidence $0 buys. The verdict it earns is `KIT-PASS(FAKE)`: it proves DRIVER
 *     LOGIC against shapes transcribed from the published docs and OpenAPI spec, and every one of
 *     those shapes stays ASSUMED until `memory-turbopuffer.live.test.ts` buys it against the real
 *     service. There is no docker arm because there is no daemon — that is turbopuffer's product
 *     shape, not a gap this suite forgot.
 */

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

/** A canned client for wiring tests: answers by `METHOD path` substring, with defaults so `open()`
 * succeeds against an empty organization. */
function recordingClient(answers: Record<string, unknown> = {}): TurbopufferTransport & { calls: Call[] } {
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
      if (path === "/v1/namespaces") {
        return { namespaces: [] };
      }
      if (path.endsWith("/query")) {
        return { rows: [] };
      }
      return { rows_affected: 0 };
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

describe("turbopufferVectorNamespace", () => {
  it("puts the embedder space in the NAMESPACE, because ids are capped at 64 bytes", () => {
    const namespace = turbopufferVectorNamespace("omega_memory", "embedder-a");
    expect(namespace).toBe(turbopufferVectorNamespace("omega_memory", "embedder-a"));
    expect(namespace).toMatch(/^omega_memory_vectors_[0-9a-f]{16}$/);
    expect(turbopufferVectorNamespace("omega_memory", "embedder-b")).not.toBe(namespace);
    // And it stays inside the documented namespace-name grammar.
    expect(namespace).toMatch(/^[A-Za-z0-9\-_.]{1,128}$/);
  });
});

describe("TurbopufferMemoryStore.open", () => {
  it("probes reachability by listing namespaces — a namespace need not exist to be written to", async () => {
    const client = recordingClient();
    await TurbopufferMemoryStore.open({ client });
    expect(client.calls[0]).toMatchObject({ method: "GET", path: "/v1/namespaces" });
  });

  it("refuses to open without a transport or base URL — there is no localhost turbopuffer", async () => {
    await expect(TurbopufferMemoryStore.open({})).rejects.toThrow(/no localhost default/);
  });

  it("refuses a namespace prefix that is not a documented namespace name", async () => {
    await expect(TurbopufferMemoryStore.open({ client: recordingClient(), namespacePrefix: "has spaces" })).rejects.toThrow(/namespace name/);
  });
});

describe("TurbopufferMemoryStore.putExact", () => {
  it("stores the record as a JSON STRING in a filterable:false attribute, with no vector at all", async () => {
    const client = recordingClient();
    const store = await TurbopufferMemoryStore.open({ client });
    await store.putExact(RECORD);
    const write = client.calls.find((call) => call.path === "/v2/namespaces/omega_memory_records")!;
    const body = write.body as { distance_metric: string; schema: Record<string, unknown>; upsert_rows: Record<string, unknown>[] };
    // Documented as required on every write, including one that carries no vector.
    expect(body.distance_metric).toBe("cosine_distance");
    expect(body.schema.record).toEqual({ type: "string", filterable: false });
    const row = body.upsert_rows[0]!;
    expect(row.id).toBe(RECORD.id);
    expect(row.seq).toBe(1);
    // A string, not a structure — a structured payload is the jsonb key-reorder trap over SaaS.
    expect(typeof row.record).toBe("string");
    expect(JSON.parse(row.record as string)).toEqual(RECORD);
    // Unlike Pinecone there is no payload-only fiction to maintain: attribute-only rows are native.
    expect(row.vector).toBeUndefined();
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await TurbopufferMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.path === "/v2/namespaces/omega_memory_records")
      .map((call) => (call.body as { upsert_rows: { seq: number }[] }).upsert_rows[0]!.seq);
    expect(seqs).toEqual([1, 1]);
  });

  it("rejects a record id over the documented 64-byte cap, naming the record instead of dying mid-batch", async () => {
    const store = await TurbopufferMemoryStore.open({ client: createFakeTurbopufferTransport() });
    await expect(store.putExact({ ...RECORD, id: "m".repeat(65) })).rejects.toThrow(/64-byte id limit/);
  });
});

describe("TurbopufferMemoryStore.list", () => {
  it("sorts by seq, because the scan reads in ID order — the service's order, not insertion order", async () => {
    const fake = createFakeTurbopufferTransport();
    const store = await TurbopufferMemoryStore.open({ client: fake });
    // "mem_b" first: id order would report mem_a first, so only seq can pass this.
    await store.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await store.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("scans with include_attributes, because a query returns id ONLY without it", async () => {
    const client = recordingClient();
    const store = await TurbopufferMemoryStore.open({ client });
    await store.list();
    const scan = client.calls.find((call) => call.path === "/v2/namespaces/omega_memory_records/query")!;
    const body = scan.body as { rank_by: unknown[]; include_attributes: boolean; top_k: number };
    expect(body.include_attributes).toBe(true);
    expect(body.rank_by).toEqual(["id", "asc"]);
    expect(body.top_k).toBe(1000);
  });

  it("delete removes the record and its vector row in THIS space, and reports existence honestly", async () => {
    const embedder = createForgeEmbedder(8);
    const fake = createFakeTurbopufferTransport();
    const store = await TurbopufferMemoryStore.open({ client: fake, embedder });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(await store.vectorSearch({ text: "q", recordIds: [RECORD.id], scopes: ["agent"] })).toMatchObject({ matches: [] });
    expect(await store.delete(RECORD.id)).toBe(false);
  });

  it("re-learns seq at open, so a second store on the same namespaces preserves the order", async () => {
    const fake = createFakeTurbopufferTransport();
    const first = await TurbopufferMemoryStore.open({ client: fake });
    await first.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await first.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    const second = await TurbopufferMemoryStore.open({ client: fake });
    expect((await second.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("pages the scan by id, because there is no export endpoint", async () => {
    const fake = createFakeTurbopufferTransport();
    const store = await TurbopufferMemoryStore.open({ client: fake });
    // 1,001 records forces a second page: the driver must advance an `id > last` filter.
    for (let i = 0; i < 1_001; i += 1) {
      await store.putExact({ ...RECORD, id: `mem_${String(i).padStart(5, "0")}` });
    }
    expect((await store.list()).length).toBe(1_001);
    const paged = fake.calls.filter(
      (call) => call.path === "/v2/namespaces/omega_memory_records/query" && (call.body as { filters?: unknown }).filters !== undefined
    );
    expect(paged.length).toBeGreaterThan(0);
    expect((paged[0]!.body as { filters: unknown[] }).filters[1]).toBe("Gt");
  }, 60_000);
});

describe("TurbopufferMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await TurbopufferMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the transport", async () => {
    const client = recordingClient();
    const store = await TurbopufferMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted set down as the FILTER, in this embedder's own namespace", async () => {
    const embedder = createForgeEmbedder(16);
    const space = turbopufferVectorNamespace("omega_memory", embedder.id!);
    const client = recordingClient({
      [`${space}/query`]: { rows: [{ id: "a", embedder_id: embedder.id, exact: "[1,0,0]" }] }
    });
    const store = await TurbopufferMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    expect(response?.queryEmbedding.length).toBe(16);
    const call = client.calls.find((entry) => entry.path === `/v2/namespaces/${space}/query`)!;
    const body = call.body as { filters: unknown[]; rank_by: unknown[]; include_attributes: boolean };
    expect(body.filters).toEqual(["And", [["id", "In", ["a", "b"]], ["embedder_id", "Eq", embedder.id]]]);
    // Exact mode never asks the service to rank: it orders by id and scores in-process.
    expect(body.rank_by).toEqual(["id", "asc"]);
    expect(body.include_attributes).toBe(true);
  });

  it("parses the exact float64 STRING and ignores rows that are malformed or from another space", async () => {
    const embedder = createForgeEmbedder(8);
    const space = turbopufferVectorNamespace("omega_memory", embedder.id!);
    const client = recordingClient({
      [`${space}/query`]: {
        rows: [
          { id: "a", embedder_id: embedder.id, exact: "[0.12345678901234568,1]" },
          { id: "b", embedder_id: embedder.id, exact: "not json" },
          { id: "c", embedder_id: "someone-else", exact: "[1]" }
        ]
      }
    });
    const store = await TurbopufferMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    // Full float64 precision survives the string; the bad rows cost their candidates the semantic
    // term and nothing else, exactly as the seam's fail-soft contract requires.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
  });

  it("ranks by ANN only in ann mode, and keeps the same filter pushdown", async () => {
    const embedder = createForgeEmbedder(16);
    const space = turbopufferVectorNamespace("omega_memory", embedder.id!);
    const client = recordingClient({ [`${space}/query`]: { rows: [] } });
    const store = await TurbopufferMemoryStore.open({ client, embedder, retrievalMode: "ann", annLimit: 5 });
    await store.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const body = client.calls.find((call) => call.path === `/v2/namespaces/${space}/query`)!.body as {
      rank_by: unknown[];
      top_k: number;
    };
    expect(body.rank_by[0]).toBe("vector");
    expect(body.rank_by[1]).toBe("ANN");
    expect((body.rank_by[2] as number[]).length).toBe(16);
    expect(body.top_k).toBe(5);
  });
});

describe("TurbopufferMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await TurbopufferMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const fake = createFakeTurbopufferTransport();
    const store = await TurbopufferMemoryStore.open({ client: fake, embedder: degrading });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect(fake.rows(turbopufferVectorNamespace("omega_memory", "degrading")).size).toBe(0);
  });

  it("writes the exact float64 vector as a filterable:false string beside the native vector", async () => {
    const embedder = createForgeEmbedder(8);
    const fake = createFakeTurbopufferTransport();
    const store = await TurbopufferMemoryStore.open({ client: fake, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const row = fake.rows(turbopufferVectorNamespace("omega_memory", embedder.id!)).get(RECORD.id)!;
    // The vector id is the RECORD id: the space is the namespace, so 64 bytes stay available.
    expect(row.id).toBe(RECORD.id);
    expect(row.embedder_id).toBe(embedder.id);
    expect(typeof row.exact).toBe("string");
    expect(JSON.parse(row.exact as string)).toEqual(row.vector);
    // The durability half: a second store on the same namespaces re-embeds nothing.
    const second = await TurbopufferMemoryStore.open({ client: fake, embedder });
    expect(await second.indexVectors()).toBe(0);
  });

  it("keeps two embedder spaces apart by namespace, so neither can serve the other's vectors", async () => {
    const fake = createFakeTurbopufferTransport();
    const first = await TurbopufferMemoryStore.open({ client: fake, embedder: createForgeEmbedder(8) });
    await first.putExact(RECORD);
    expect(await first.indexVectors()).toBe(1);
    const other = { id: "another-space", embed: (): number[] => [1, 0, 0, 0, 0, 0, 0, 0] };
    const second = await TurbopufferMemoryStore.open({ client: fake, embedder: other });
    // The second space sees NO stored vector for the same record and embeds it afresh.
    expect(await second.indexVectors()).toBe(1);
    expect(fake.rows(turbopufferVectorNamespace("omega_memory", "another-space")).size).toBe(1);
  });
});

describe("TurbopufferMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await TurbopufferMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

describe("TurbopufferMemoryStore conformance (FAKE transport — KIT-PASS(FAKE), driver logic only)", () => {
  const EMBEDDER = createForgeEmbedder(32);

  it("meets the full bar against the emulator: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakeTurbopufferTransport>();
    const report = await runMemoryStoreConformance(
      {
        name: "turbopuffer-fake",
        legs: "options",
        create: async (legs, bundle) => {
          // A FRESH emulated organization per store — a fake that reuses namespaces measures
          // yesterday's corpus.
          const fake = createFakeTurbopufferTransport();
          const store = await TurbopufferMemoryStore.open({ ...legs, client: fake });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted vector by 1e-9 through the fake's LIVE row
        // map (not the store's API), so a green base arm is provably reading what the backend
        // stores rather than a process-side shadow.
        perturbStoredVector: async (store, recordId) => {
          const fake = fakes.get(store);
          if (fake === undefined) {
            return false;
          }
          const row = fake.rows(turbopufferVectorNamespace("omega_memory", EMBEDDER.id ?? "unknown")).get(recordId);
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
  }, 120_000);
});
