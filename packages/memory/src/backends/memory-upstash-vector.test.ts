import { describe, expect, it } from "vitest";

import {
  UpstashVectorMemoryStore,
  createUpstashVectorFetchClient,
  type UpstashVectorHttpClient
} from "./memory-upstash-vector.js";
import { createFakeUpstashVectorIndex, type FakeUpstashVectorIndex } from "./memory-upstash-vector-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * TWO EVIDENCE CLASSES IN ONE FILE, LABELLED SO THEY CANNOT BE CONFLATED.
 *
 *  1. Wiring tests against a RECORDING fake — the driver's pure logic: namespaces, placeholder
 *     minting, seq, string round-trips, decline paths, the exact/ann split.
 *  2. THE CONFORMANCE KIT against a FULL fake transport that enforces the documented Upstash
 *     semantics (fixed dimension on upsert, cursor pagination `"0"` → `""`, arbitrary range
 *     order). This is the tranche's SaaS bar: the kit proves the DRIVER meets the retrieval law —
 *     byte-identical, falsifiers red, canary firing, clamp held — and it proves NOTHING about the
 *     real service. The row this earns is **KIT-PASS(FAKE)**, never a daemon-proven PASS; the wire
 *     itself is `memory-upstash-vector.live.test.ts`'s job, which skips visibly without
 *     credentials. The pgvector lesson stands: a fake returns whatever this file imagines the
 *     service returns, which is exactly why the verdict is labelled.
 */

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

function recordingClient(answers: Record<string, unknown> = {}): UpstashVectorHttpClient & { calls: Call[] } {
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
      // Default shapes so `open()` succeeds: a 32-wide index, empty namespaces.
      if (path === "/info") {
        return { result: { dimension: 32, similarityFunction: "COSINE" } };
      }
      if (path.startsWith("/range/")) {
        return { result: { nextCursor: "", vectors: [] } };
      }
      return { result: "Success" };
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
  createdAt: "2026-08-08T00:00:00.000Z",
  updatedAt: "2026-08-08T00:00:00.000Z"
};

describe("createUpstashVectorFetchClient", () => {
  it("refuses to exist without a url — a SaaS endpoint has no localhost default worth inventing", () => {
    expect(() => createUpstashVectorFetchClient({ url: "" })).toThrow(/REST url/);
  });

  it("sends the bearer token, strips trailing slashes, and sends NO body on GET /info", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: unknown, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ result: { dimension: 4 } }), { status: 200 });
    }) as typeof fetch;
    const client = createUpstashVectorFetchClient({ url: "https://idx.upstash.io/", token: "tok_abc", fetch: fakeFetch });
    await client.request("GET", "/info");
    expect(seen[0]?.url).toBe("https://idx.upstash.io/info");
    expect((seen[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer tok_abc");
    expect(seen[0]?.init.body).toBeUndefined();
  });

  it("throws on a non-2xx with the status and a body snippet — the service's own error, not a shrug", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ error: "Invalid vector dimension: 8", status: 422 }), { status: 422 })) as typeof fetch;
    const client = createUpstashVectorFetchClient({ url: "https://idx.upstash.io", fetch: fakeFetch });
    await expect(client.request("POST", "/upsert/ns", [{ id: "a" }])).rejects.toThrow(/422.*Invalid vector dimension/);
  });
});

describe("UpstashVectorMemoryStore.open", () => {
  it("learns the dimension from /info — the width the service enforces on every upsert", async () => {
    const client = recordingClient({ "GET /info": { result: { dimension: 7 } } });
    const store = await UpstashVectorMemoryStore.open({ client });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.path === "/upsert/omega_memory_records");
    expect(((upsert?.body as Record<string, unknown>[])[0]!.vector as number[]).length).toBe(7);
  });

  it("falls back to vectorDimensions when /info reports none, and refuses when neither exists", async () => {
    const blind = { "GET /info": { result: {} } };
    const store = await UpstashVectorMemoryStore.open({ client: recordingClient(blind), vectorDimensions: 5 });
    await store.putExact(RECORD);
    await expect(UpstashVectorMemoryStore.open({ client: recordingClient(blind) })).rejects.toThrow(/no dimension/);
  });

  it("demands either a client or upstash options rather than dialling nowhere", async () => {
    await expect(UpstashVectorMemoryStore.open({})).rejects.toThrow(/client or upstash/);
  });
});

describe("UpstashVectorMemoryStore.putExact", () => {
  it("passes the id through UNFOLDED, mints the cosine-safe placeholder, and stores the record as a JSON STRING", async () => {
    const client = recordingClient();
    const store = await UpstashVectorMemoryStore.open({ client });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.path === "/upsert/omega_memory_records");
    expect(upsert?.method).toBe("POST");
    const point = (upsert?.body as Record<string, unknown>[])[0]!;
    // Upstash ids are free strings: no point-id hash, nothing folded.
    expect(point.id).toBe(RECORD.id);
    // The placeholder a dense index demands: [1, 0, …] — cosine refuses the zero vector.
    const vector = point.vector as number[];
    expect(vector.length).toBe(32);
    expect(vector[0]).toBe(1);
    expect(vector.slice(1).every((v) => v === 0)).toBe(true);
    const metadata = point.metadata as Record<string, unknown>;
    // A string, not a structure — a structured metadata record is the jsonb key-reorder trap.
    expect(typeof metadata.record).toBe("string");
    expect(JSON.parse(metadata.record as string)).toEqual(RECORD);
    expect(metadata.seq).toBe(1);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await UpstashVectorMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.path === "/upsert/omega_memory_records")
      .map((call) => ((call.body as { metadata: { seq: number } }[])[0]!.metadata as { seq: number }).seq);
    expect(seqs).toEqual([1, 1]);
  });

  it("prefixes both namespaces so tenants can share an index without sharing data", async () => {
    const client = recordingClient();
    const store = await UpstashVectorMemoryStore.open({ client, namespacePrefix: "tenant_a", embedder: createForgeEmbedder(32) });
    await store.putExact(RECORD);
    await store.indexVectors();
    const paths = client.calls.map((call) => call.path);
    expect(paths).toContain("/upsert/tenant_a_records");
    expect(paths).toContain("/range/tenant_a_vectors");
  });
});

describe("UpstashVectorMemoryStore.list", () => {
  it("sorts by seq, because range order is the index's own — noise, not insertion order", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      "/range/omega_memory_records": {
        result: {
          nextCursor: "",
          vectors: [
            { id: later.id, metadata: { id: later.id, seq: 2, record: JSON.stringify(later) } },
            { id: RECORD.id, metadata: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }
          ]
        }
      }
    });
    const store = await UpstashVectorMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
  });

  it("follows the cursor from \"0\" until the service answers \"\"", async () => {
    const pages: Record<string, { nextCursor: string; vectors: unknown[] }> = {
      "0": { nextCursor: "1", vectors: [{ id: RECORD.id, metadata: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }] },
      "1": { nextCursor: "", vectors: [{ id: "mem_2", metadata: { id: "mem_2", seq: 2, record: JSON.stringify({ ...RECORD, id: "mem_2" }) } }] }
    };
    const client = recordingClient({
      "/range/omega_memory_records": (call: Call) => ({ result: pages[(call.body as { cursor: string }).cursor] })
    });
    const store = await UpstashVectorMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_2"]);
    const cursors = client.calls.filter((call) => call.path === "/range/omega_memory_records").map((call) => (call.body as { cursor: string }).cursor);
    // open() ranges once to learn seq, list() ranges again — both walks start at "0" and follow "1".
    expect(cursors).toEqual(["0", "1", "0", "1"]);
  });
});

describe("UpstashVectorMemoryStore.delete", () => {
  it("DELETEs from both namespaces and believes the service's own deleted count", async () => {
    const client = recordingClient({ "/delete/omega_memory_records": { result: { deleted: 1 } } });
    const store = await UpstashVectorMemoryStore.open({ client });
    expect(await store.delete("mem_gone")).toBe(true);
    const deletes = client.calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.path)).toEqual(["/delete/omega_memory_records", "/delete/omega_memory_vectors"]);
    expect(deletes[0]?.body).toEqual({ ids: ["mem_gone"] });
  });

  it("reports false when the service deleted nothing", async () => {
    const client = recordingClient({ "/delete/omega_memory_records": { result: { deleted: 0 } } });
    const store = await UpstashVectorMemoryStore.open({ client });
    expect(await store.delete("mem_never")).toBe(false);
  });
});

describe("UpstashVectorMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await UpstashVectorMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the server", async () => {
    const client = recordingClient();
    const store = await UpstashVectorMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("exact mode: range-scans the vectors namespace and clamps to the embedder space AND the admitted ids in the driver", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      "/range/omega_memory_vectors": {
        result: {
          nextCursor: "",
          vectors: [
            { id: "a", metadata: { id: "a", embedder_id: embedder.id, exact: "[0.12345678901234568,1]" } },
            { id: "stale", metadata: { id: "stale", embedder_id: "someone-else", exact: "[1,1]" } },
            { id: "foreign", metadata: { id: "foreign", embedder_id: embedder.id, exact: "[2,2]" } },
            { id: "b", metadata: { id: "b", embedder_id: embedder.id, exact: "not json" } },
            { id: "c", metadata: { id: "c", embedder_id: embedder.id } }
          ]
        }
      }
    });
    const store = await UpstashVectorMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    // Full float64 precision survives the string; the stale space, the unadmitted id and the two
    // malformed rows cost their candidates the semantic term and nothing else.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
    expect(response?.queryEmbedding.length).toBe(16);
    expect(client.calls.some((call) => call.path.startsWith("/query/"))).toBe(false);
  });

  it("ann mode: asks /query with topK and the embedder-space filter, never the vectors themselves", async () => {
    const embedder = createForgeEmbedder(32);
    const client = recordingClient({ "/query/omega_memory_vectors": { result: [] } });
    const store = await UpstashVectorMemoryStore.open({ client, embedder, retrievalMode: "ann", annLimit: 5 });
    await store.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const query = client.calls.find((call) => call.path === "/query/omega_memory_vectors")!;
    const body = query.body as { topK: number; filter: string; includeVectors: boolean; includeMetadata: boolean; vector: number[] };
    expect(body.topK).toBe(5);
    expect(body.filter).toBe(`embedder_id = '${embedder.id}'`);
    expect(body.includeVectors).toBe(false);
    expect(body.includeMetadata).toBe(true);
    expect(body.vector.length).toBe(32);
  });

  it("ann mode falls back to the exact scan when the embedder's width does not match the index", async () => {
    const embedder = createForgeEmbedder(8); // index is 32-wide: /query would be asked to guess
    const client = recordingClient();
    const store = await UpstashVectorMemoryStore.open({ client, embedder, retrievalMode: "ann" });
    await store.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    expect(client.calls.some((call) => call.path.startsWith("/query/"))).toBe(false);
    expect(client.calls.some((call) => call.path === "/range/omega_memory_vectors")).toBe(true);
  });
});

describe("UpstashVectorMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await UpstashVectorMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      "/range/omega_memory_records": {
        result: { nextCursor: "", vectors: [{ id: RECORD.id, metadata: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }] }
      }
    });
    const store = await UpstashVectorMemoryStore.open({ client, embedder: degrading });
    expect(await store.indexVectors()).toBe(0);
    expect(client.calls.some((call) => call.path === "/upsert/omega_memory_vectors")).toBe(false);
  });

  it("writes the real embedding as the native vector when the width matches, with the exact float64 STRING beside it", async () => {
    const embedder = createForgeEmbedder(32);
    const client = recordingClient({
      "/range/omega_memory_records": {
        result: { nextCursor: "", vectors: [{ id: RECORD.id, metadata: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }] }
      }
    });
    const store = await UpstashVectorMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(1);
    const upsert = client.calls.find((call) => call.path === "/upsert/omega_memory_vectors")!;
    const point = (upsert.body as Record<string, unknown>[])[0]!;
    const metadata = point.metadata as Record<string, unknown>;
    expect(metadata.embedder_id).toBe(embedder.id);
    expect(typeof metadata.exact).toBe("string");
    expect(JSON.parse(metadata.exact as string)).toEqual(point.vector);
  });

  it("rides the placeholder as the native vector when the embedder's width mismatches the index — exact still carries the truth", async () => {
    const embedder = createForgeEmbedder(8); // index is 32-wide; an 8-wide native upsert would be a 422
    const client = recordingClient({
      "/range/omega_memory_records": {
        result: { nextCursor: "", vectors: [{ id: RECORD.id, metadata: { id: RECORD.id, seq: 1, record: JSON.stringify(RECORD) } }] }
      }
    });
    const store = await UpstashVectorMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(1);
    const upsert = client.calls.find((call) => call.path === "/upsert/omega_memory_vectors")!;
    const point = (upsert.body as Record<string, unknown>[])[0]!;
    expect((point.vector as number[]).length).toBe(32);
    expect((JSON.parse((point.metadata as { exact: string }).exact) as number[]).length).toBe(8);
  });
});

describe("UpstashVectorMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await UpstashVectorMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

/* ------------------------------------------------------------- the kit, on a FAKE transport */

// The fake lives in `memory-upstash-vector-fake.ts` (a real module, so `run-kit.mjs` can import it
// from dist; NOT in the barrel — a fake in the product barrel is a footgun). It enforces the
// documented semantics: fixed dimension (422), cursor pagination `"0"` → `""`, REVERSED range order.

const KIT_EMBEDDER = createForgeEmbedder(32);

describe("UpstashVectorMemoryStore conformance (FAKE transport — the row this earns is KIT-PASS(FAKE), not PASS)", () => {
  it("meets the full bar against the fake: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakeUpstashVectorIndex>();
    const report = await runMemoryStoreConformance(
      {
        name: "upstash-vector(fake)",
        legs: "options",
        create: async (legs, bundle) => {
          // A FRESH index per store: the kit demands an otherwise-EMPTY store every time.
          const fake = createFakeUpstashVectorIndex({ dimension: 32 });
          const store = await UpstashVectorMemoryStore.open({ ...legs, client: fake.client });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted `exact` string by 1e-9 OUT OF BAND —
        // directly in the fake's map, not through the store's API — so a green base arm is provably
        // reading what the (fake) service stores rather than a shadow the process kept.
        perturbStoredVector: async (store, recordId) => {
          const row = fakes.get(store)?.namespace("omega_memory_vectors").get(recordId);
          if (row?.metadata === undefined || typeof row.metadata.exact !== "string") {
            return false;
          }
          const vector = JSON.parse(row.metadata.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          row.metadata.exact = JSON.stringify(vector);
          return true;
        },
        dispose: async (store) => {
          await (store as UpstashVectorMemoryStore).close();
          fakes.delete(store);
        }
      },
      { embedder: KIT_EMBEDDER, graph: true, lexical: true }
    );

    expect(report.reasons).toEqual([]);
    expect(report.verdict).toBe("PASS");
    expect(report.legsMode).toBe("full");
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
    expect(clamp?.foreignIdsOffered ?? 0).toBeGreaterThan(0);
  }, 120_000);

  it("the fake is not a yes-machine: it 422s a wrong-width upsert, which is what makes the placeholder path evidence", async () => {
    const fake = createFakeUpstashVectorIndex({ dimension: 32 });
    await expect(fake.client.request("POST", "/upsert/ns", [{ id: "a", vector: [1, 2, 3] }])).rejects.toThrow(/422.*expected: 32/);
    // And the driver never trips it: every record row rides the full-width placeholder.
    const store = await UpstashVectorMemoryStore.open({ client: fake.client });
    await store.putExact(RECORD);
    expect(fake.namespace("omega_memory_records").get(RECORD.id)?.vector.length).toBe(32);
  });
});
