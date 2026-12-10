import { describe, expect, it } from "vitest";

import { PineconeMemoryStore, pineconeVectorId, type PineconeTransport } from "./memory-pinecone.js";
import { createFakePineconeTransport, type FakePineconeTransport } from "./memory-pinecone-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * TWO EVIDENCE CLASSES IN ONE FILE, each named for what it is:
 *
 *  1. Wiring tests against a canned recording client — the driver's PURE logic and request shapes,
 *     deliberately NOT equivalence evidence (a canned client returns whatever this file imagines).
 *  2. THE CONFORMANCE KIT against the in-process emulator (`memory-pinecone-fake.ts`) — the full
 *     bar (byte-identity, falsifiers red, canary firing, clamp held), which for a SaaS-only
 *     backend is the strongest evidence $0 buys. The verdict it earns is `KIT-PASS(FAKE)`: it
 *     proves DRIVER LOGIC against shapes transcribed from the published REST reference, and every
 *     one of those shapes stays ASSUMED until `memory-pinecone.live.test.ts` buys it against the
 *     real service. There is no docker arm because there is no daemon — that is Pinecone's product
 *     shape, not a gap this suite forgot.
 */

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
}

/** A canned client for wiring tests: answers by path-substring, with defaults so `open()` succeeds
 * against an empty 8-dimensional index. */
function recordingClient(answers: Record<string, unknown> = {}, dimension = 8): PineconeTransport & { calls: Call[] } {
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
      if (path.startsWith("/describe_index_stats")) {
        return { namespaces: {}, dimension, indexFullness: 0, totalVectorCount: 0 };
      }
      if (path.startsWith("/vectors/list")) {
        return { vectors: [], namespace: "", usage: { readUnits: 1 } };
      }
      if (path.startsWith("/vectors/fetch")) {
        return { vectors: {}, namespace: "", usage: { readUnits: 1 } };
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
  createdAt: "2026-08-08T00:00:00.000Z",
  updatedAt: "2026-08-08T00:00:00.000Z"
};

describe("pineconeVectorId", () => {
  it("prefixes the record id with a 16-hex digest of the embedder space", () => {
    const id = pineconeVectorId("embedder-a", "mem_fixed_1");
    expect(id).toBe(pineconeVectorId("embedder-a", "mem_fixed_1"));
    expect(id).toMatch(/^[0-9a-f]{16}:mem_fixed_1$/);
    expect(pineconeVectorId("embedder-b", "mem_fixed_1")).not.toBe(id);
    expect(pineconeVectorId("embedder-a", "mem_fixed_2")).not.toBe(id);
  });
});

describe("PineconeMemoryStore.open", () => {
  it("learns the index dimension from describe_index_stats — the reachability check and the width in one call", async () => {
    const client = recordingClient({}, 32);
    await PineconeMemoryStore.open({ client });
    expect(client.calls[0]).toMatchObject({ method: "POST", path: "/describe_index_stats" });
  });

  it("refuses an index that reports no dimension — only dense serverless indexes are supported", async () => {
    const client = recordingClient({ describe_index_stats: { namespaces: {} } });
    await expect(PineconeMemoryStore.open({ client })).rejects.toThrow(/no dimension/);
  });

  it("refuses a configured width that contradicts the index's actual dimension", async () => {
    const client = recordingClient({}, 32);
    await expect(PineconeMemoryStore.open({ client, vectorDimensions: 16 })).rejects.toThrow(/contradicts/);
  });

  it("refuses to open without a transport or host — there is no localhost Pinecone to default to", async () => {
    await expect(PineconeMemoryStore.open({})).rejects.toThrow(/no localhost default/);
  });
});

describe("PineconeMemoryStore.putExact", () => {
  it("stores the record as a JSON STRING in metadata under a placeholder vector of the index's width", async () => {
    const client = recordingClient({}, 8);
    const store = await PineconeMemoryStore.open({ client });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.path === "/vectors/upsert")!;
    const body = upsert.body as { namespace: string; vectors: { id: string; values: number[]; metadata: Record<string, unknown> }[] };
    expect(body.namespace).toBe("omega_memory_records");
    const vector = body.vectors[0]!;
    expect(vector.id).toBe(RECORD.id);
    // No payload-only shape exists in Pinecone: the placeholder is the index's width, unit-first
    // (the service rejects all-zero dense vectors), and never read.
    expect(vector.values).toHaveLength(8);
    expect(vector.values[0]).toBe(1);
    // A string, not a structure — a structured payload is the jsonb key-reorder trap over SaaS.
    expect(typeof vector.metadata.record).toBe("string");
    expect(JSON.parse(vector.metadata.record as string)).toEqual(RECORD);
    expect(vector.metadata.seq).toBe(1);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient({}, 8);
    const store = await PineconeMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.path === "/vectors/upsert")
      .map((call) => (call.body as { vectors: { metadata: { seq: number } }[] }).vectors[0]!.metadata.seq);
    expect(seqs).toEqual([1, 1]);
  });

  it("propagates the service's 40KB metadata rejection loudly — never truncates a record", async () => {
    const fake = createFakePineconeTransport({ dimension: 8 });
    const store = await PineconeMemoryStore.open({ client: fake });
    await expect(store.putExact({ ...RECORD, content: "x".repeat(41_000) })).rejects.toThrow(/exceeds the limit/);
  });
});

describe("PineconeMemoryStore.list", () => {
  it("sorts by seq, because the service lists ids in ITS order (lexicographic in the fake) — noise, not insertion order", async () => {
    const fake = createFakePineconeTransport({ dimension: 8 });
    const store = await PineconeMemoryStore.open({ client: fake });
    // "mem_b" first: lexicographic id order would report mem_a first, so only seq can pass this.
    await store.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await store.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("delete removes the record and its vector row in THIS space, and reports existence honestly", async () => {
    const embedder = createForgeEmbedder(8);
    const fake = createFakePineconeTransport({ dimension: 8 });
    const store = await PineconeMemoryStore.open({ client: fake, embedder });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(await store.vectorSearch({ text: "q", recordIds: [RECORD.id], scopes: ["agent"] })).toMatchObject({ matches: [] });
    expect(await store.delete(RECORD.id)).toBe(false);
  });

  it("re-learns seq at open, so a second store on the same index preserves the order", async () => {
    const fake = createFakePineconeTransport({ dimension: 8 });
    const first = await PineconeMemoryStore.open({ client: fake });
    await first.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await first.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    const second = await PineconeMemoryStore.open({ client: fake });
    expect((await second.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });
});

describe("PineconeMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await PineconeMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the transport", async () => {
    const client = recordingClient();
    const store = await PineconeMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted set down as the FETCH itself: only admitted ids, in this embedder's space, are requested", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient(
      {
        "/vectors/fetch": {
          vectors: {
            [pineconeVectorId(embedder.id!, "a")]: {
              id: pineconeVectorId(embedder.id!, "a"),
              values: [0, 0],
              metadata: { id: "a", embedder_id: embedder.id, exact: "[1,0,0]" }
            }
          }
        }
      },
      16
    );
    const store = await PineconeMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    expect(response?.queryEmbedding.length).toBe(16);
    const fetch = client.calls.find((call) => call.path.startsWith("/vectors/fetch"))!;
    const params = new URLSearchParams(fetch.path.split("?")[1]);
    expect(params.getAll("ids")).toEqual([pineconeVectorId(embedder.id!, "a"), pineconeVectorId(embedder.id!, "b")]);
    expect(params.get("namespace")).toBe("omega_memory_vectors");
  });

  it("parses the exact float64 STRING and ignores rows that are malformed or from another space", async () => {
    const embedder = createForgeEmbedder(8);
    const goodId = pineconeVectorId(embedder.id!, "a");
    const client = recordingClient(
      {
        "/vectors/fetch": {
          vectors: {
            [goodId]: { id: goodId, values: [0], metadata: { id: "a", embedder_id: embedder.id, exact: "[0.12345678901234568,1]" } },
            malformed: { id: "malformed", values: [0], metadata: { id: "b", embedder_id: embedder.id, exact: "not json" } },
            foreign: { id: "foreign", values: [0], metadata: { id: "c", embedder_id: "someone-else", exact: "[1]" } }
          }
        }
      },
      8
    );
    const store = await PineconeMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    // Full float64 precision survives the string; the bad rows cost their candidates the semantic
    // term and nothing else, exactly as the seam's fail-soft contract requires.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
  });

  it("uses the /query endpoint only in ann mode, with the space and admitted-id filters", async () => {
    const embedder = createForgeEmbedder(16);
    const exactClient = recordingClient({}, 16);
    const exactStore = await PineconeMemoryStore.open({ client: exactClient, embedder });
    await exactStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    expect(exactClient.calls.some((call) => call.path === "/query")).toBe(false);

    const annClient = recordingClient({ "POST /query": { matches: [] } }, 16);
    const annStore = await PineconeMemoryStore.open({ client: annClient, embedder, retrievalMode: "ann", annLimit: 5 });
    await annStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const query = annClient.calls.find((call) => call.path === "/query")!;
    const body = query.body as { topK: number; filter: { $and: unknown[] }; includeValues: boolean; namespace: string };
    expect(body.topK).toBe(5);
    expect(body.namespace).toBe("omega_memory_vectors");
    expect(body.filter.$and).toEqual([{ embedder_id: { $eq: embedder.id } }, { id: { $in: ["a"] } }]);
    // The native vector is float32 server-side and never scored; only the exact string is read.
    expect(body.includeValues).toBe(false);
  });
});

describe("PineconeMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await PineconeMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const fake = createFakePineconeTransport({ dimension: 8 });
    const store = await PineconeMemoryStore.open({ client: fake, embedder: degrading });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect(fake.calls.some((call) => call.path === "/vectors/upsert" && (call.body as { namespace: string }).namespace === "omega_memory_vectors")).toBe(false);
  });

  it("keeps every vectors upsert request under the service's 2 MB cap, however wide the embedder is", async () => {
    // 1,536 numbers per vector (OpenAI-sized, ~29 KB of exact-vector metadata each): 100 of them were one ~3 MB request and a live 400.
    const wide = { id: "wide-1536", embed: (text: string) => Array.from({ length: 1536 }, (_, i) => Math.sin(text.length + i * 0.37)) };
    const fake = createFakePineconeTransport({ dimension: 8 });
    const store = await PineconeMemoryStore.open({ client: fake, embedder: wide });
    for (let i = 0; i < 100; i += 1) await store.putExact({ ...RECORD, id: `mem_${i}`, content: `fact number ${i}` });
    expect(await store.indexVectors()).toBe(100);
    const upserts = fake.calls.filter((call) => call.path === "/vectors/upsert" && (call.body as { namespace: string }).namespace === "omega_memory_vectors");
    expect(upserts.length).toBeGreaterThan(1);
    for (const call of upserts) expect(JSON.stringify(call.body).length).toBeLessThan(1_800_000);
    expect(upserts.reduce((n, call) => n + (call.body as { vectors: unknown[] }).vectors.length, 0)).toBe(100);
  });

  it("writes the exact float64 vector as a string beside real native values, and re-embeds nothing on reopen", async () => {
    const embedder = createForgeEmbedder(8);
    const fake = createFakePineconeTransport({ dimension: 8 });
    const store = await PineconeMemoryStore.open({ client: fake, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const upsert = fake.calls.find((call) => call.path === "/vectors/upsert" && (call.body as { namespace: string }).namespace === "omega_memory_vectors")!;
    const vector = (upsert.body as { vectors: { id: string; values: number[]; metadata: Record<string, unknown> }[] }).vectors[0]!;
    expect(vector.id).toBe(pineconeVectorId(embedder.id!, RECORD.id));
    expect(vector.values).toHaveLength(8);
    expect(typeof vector.metadata.exact).toBe("string");
    expect(JSON.parse(vector.metadata.exact as string)).toEqual(vector.values);
    // The durability half: a second store on the same index finds the row by its space prefix.
    const second = await PineconeMemoryStore.open({ client: fake, embedder });
    expect(await second.indexVectors()).toBe(0);
  });

  it("falls back to the placeholder for native values when the embedder's width differs from the index's", async () => {
    const embedder = createForgeEmbedder(4);
    const fake = createFakePineconeTransport({ dimension: 8 });
    const store = await PineconeMemoryStore.open({ client: fake, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const upsert = fake.calls.find((call) => call.path === "/vectors/upsert" && (call.body as { namespace: string }).namespace === "omega_memory_vectors")!;
    const vector = (upsert.body as { vectors: { values: number[]; metadata: Record<string, unknown> }[] }).vectors[0]!;
    // Native values must fit the index; the truth rides in `exact`, which keeps its own width.
    expect(vector.values).toHaveLength(8);
    expect(JSON.parse(vector.metadata.exact as string)).toHaveLength(4);
  });
});

describe("PineconeMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await PineconeMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

describe("PineconeMemoryStore conformance (FAKE transport — KIT-PASS(FAKE), driver logic only)", () => {
  const EMBEDDER = createForgeEmbedder(32);

  it("meets the full bar against the emulator: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakePineconeTransport>();
    const report = await runMemoryStoreConformance(
      {
        name: "pinecone-fake",
        legs: "options",
        create: async (legs, bundle) => {
          // A FRESH emulated index per store — a fake that reuses namespaces measures yesterday's corpus.
          const fake = createFakePineconeTransport({ dimension: 32 });
          const store = await PineconeMemoryStore.open({ ...legs, client: fake });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted vector by 1e-9 through the RAW transport
        // (not the store's API), so a green base arm is provably reading what the backend stores
        // rather than a process-side shadow.
        perturbStoredVector: async (store, recordId) => {
          const fake = fakes.get(store);
          if (fake === undefined) {
            return false;
          }
          const vectorId = pineconeVectorId(EMBEDDER.id ?? "unknown", recordId);
          const params = new URLSearchParams({ namespace: "omega_memory_vectors" });
          params.append("ids", vectorId);
          const got = (await fake.request("GET", `/vectors/fetch?${params.toString()}`)) as {
            vectors?: Record<string, { values?: number[]; metadata?: Record<string, unknown> }>;
          };
          const stored = got.vectors?.[vectorId];
          if (stored === undefined || typeof stored.metadata?.exact !== "string") {
            return false;
          }
          const vector = JSON.parse(stored.metadata.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          await fake.request("POST", "/vectors/upsert", {
            namespace: "omega_memory_vectors",
            vectors: [{ id: vectorId, values: stored.values, metadata: { ...stored.metadata, exact: JSON.stringify(vector) } }]
          });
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
