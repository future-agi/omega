import { describe, expect, it } from "vitest";

import {
  S3VectorsMemoryStore,
  S3_VECTORS_EXACT_BLOB_KEY,
  S3_VECTORS_RECORD_BLOB_KEY,
  s3VectorsVectorKey,
  type S3VectorsTransport
} from "./memory-s3-vectors.js";
import { createFakeS3VectorsTransport, type FakeS3VectorsTransport } from "./memory-s3-vectors-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * TWO EVIDENCE CLASSES IN ONE FILE, each named for what it is:
 *
 *  1. Wiring tests against a canned recording client — the driver's PURE logic and request shapes,
 *     deliberately NOT equivalence evidence (a canned client returns whatever this file imagines).
 *  2. THE CONFORMANCE KIT against the in-process emulator (`memory-s3-vectors-fake.ts`) — the full
 *     bar, which for a SaaS-only backend is the strongest evidence $0 buys. The verdict it earns is
 *     `KIT-PASS(FAKE)`: it proves DRIVER LOGIC against shapes transcribed from the published AWS
 *     API reference, and every one of those shapes stays ASSUMED until
 *     `memory-s3-vectors.live.test.ts` buys it against the real service. There is no docker arm
 *     because there is no daemon.
 *
 * SigV4 is NOT exercised here — the fake replaces the transport, so signing is proven separately in
 * `aws-sigv4.test.ts` against AWS's own published signature. Saying which file buys which claim is
 * the point of splitting them.
 */

const BUCKET = "omega-smoke-bucket";
const PREFIX = "omega-memory";
const RECORDS_INDEX = `${PREFIX}-records`;
const VECTORS_INDEX = `${PREFIX}-vectors`;

/** A bucket provisioned the way this driver requires: the blob keys named non-filterable. */
function provisioned(vectorDimension = 32): FakeS3VectorsTransport {
  return createFakeS3VectorsTransport({
    vectorBucketName: BUCKET,
    indexes: {
      // The records index carries only a placeholder vector, so dimension 1 is the honest width.
      [RECORDS_INDEX]: { dimension: 1, nonFilterableMetadataKeys: [S3_VECTORS_RECORD_BLOB_KEY] },
      [VECTORS_INDEX]: { dimension: vectorDimension, nonFilterableMetadataKeys: [S3_VECTORS_EXACT_BLOB_KEY] }
    }
  });
}

interface Call {
  readonly operation: string;
  readonly body: unknown;
}

/** A canned client for wiring tests: answers by operation name, with defaults so `open()` succeeds
 * against an empty, correctly-provisioned bucket. */
function recordingClient(answers: Record<string, unknown> = {}, vectorDimension = 8): S3VectorsTransport & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async request(operation: string, body: unknown): Promise<unknown> {
      calls.push({ operation, body });
      const answer = answers[operation];
      if (answer !== undefined) {
        return typeof answer === "function" ? (answer as (call: Call) => unknown)({ operation, body }) : answer;
      }
      if (operation === "GetIndex") {
        const indexName = String((body as { indexName?: unknown }).indexName);
        return {
          index: {
            indexName,
            dimension: indexName === RECORDS_INDEX ? 1 : vectorDimension,
            dataType: "float32",
            distanceMetric: "cosine",
            metadataConfiguration: {
              nonFilterableMetadataKeys: [indexName === RECORDS_INDEX ? S3_VECTORS_RECORD_BLOB_KEY : S3_VECTORS_EXACT_BLOB_KEY]
            }
          }
        };
      }
      if (operation === "ListVectors") {
        return { vectors: [] };
      }
      if (operation === "GetVectors") {
        return { vectors: [] };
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

describe("s3VectorsVectorKey", () => {
  it("prefixes the record id with a 16-hex digest of the embedder space", () => {
    const key = s3VectorsVectorKey("embedder-a", "mem_fixed_1");
    expect(key).toBe(s3VectorsVectorKey("embedder-a", "mem_fixed_1"));
    expect(key).toMatch(/^[0-9a-f]{16}:mem_fixed_1$/);
    expect(s3VectorsVectorKey("embedder-b", "mem_fixed_1")).not.toBe(key);
  });
});

describe("S3VectorsMemoryStore.open", () => {
  it("learns both index dimensions from GetIndex — the reachability check and the widths in one pass", async () => {
    const client = recordingClient({}, 32);
    await S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET });
    expect(client.calls[0]).toMatchObject({ operation: "GetIndex", body: { indexName: RECORDS_INDEX } });
    expect(client.calls[1]).toMatchObject({ operation: "GetIndex", body: { indexName: VECTORS_INDEX } });
  });

  it("REFUSES an index whose blob key is filterable — the 2KB cap cannot be repaired at write time", async () => {
    const client = recordingClient({
      GetIndex: (call: Call) => ({
        index: {
          dimension: 8,
          // Provisioned without the blob key: on the real service this is IRREVERSIBLE, so the
          // driver must refuse to open rather than discover it as a 400 on the first big record.
          metadataConfiguration: { nonFilterableMetadataKeys: [] },
          indexName: String((call.body as { indexName: string }).indexName)
        }
      })
    });
    await expect(S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET })).rejects.toThrow(/nonFilterableMetadataKeys/);
  });

  it("refuses a configured width that contradicts the vectors index's actual dimension", async () => {
    const client = recordingClient({}, 32);
    await expect(S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET, vectorDimensions: 16 })).rejects.toThrow(/contradicts/);
  });

  it("refuses to open without a transport or credentials, and without a bucket", async () => {
    await expect(S3VectorsMemoryStore.open({ vectorBucketName: BUCKET })).rejects.toThrow(/no localhost S3 Vectors/);
    await expect(S3VectorsMemoryStore.open({ client: recordingClient(), vectorBucketName: "" })).rejects.toThrow(/vectorBucketName is required/);
  });

  it("refuses an index that does not exist — this driver never provisions", async () => {
    const fake = createFakeS3VectorsTransport({ vectorBucketName: BUCKET, indexes: {} });
    await expect(S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET })).rejects.toThrow(/never creates one/);
  });
});

describe("S3VectorsMemoryStore.putExact", () => {
  it("stores the record as a JSON STRING in NON-filterable metadata under a unit placeholder", async () => {
    const client = recordingClient();
    const store = await S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET });
    await store.putExact(RECORD);
    const put = client.calls.find((call) => call.operation === "PutVectors")!;
    const body = put.body as { indexName: string; vectors: { key: string; data: { float32: number[] }; metadata: Record<string, unknown> }[] };
    expect(body.indexName).toBe(RECORDS_INDEX);
    const vector = body.vectors[0]!;
    expect(vector.key).toBe(RECORD.id);
    // `data` is required on every vector, so records carry a placeholder of the records index's
    // width — unit-first, because an all-zero vector is rejected on a cosine index.
    expect(vector.data.float32).toEqual([1]);
    // A string, not a structure, and in the key the index declared non-filterable.
    expect(typeof vector.metadata[S3_VECTORS_RECORD_BLOB_KEY]).toBe("string");
    expect(JSON.parse(vector.metadata[S3_VECTORS_RECORD_BLOB_KEY] as string)).toEqual(RECORD);
    expect(vector.metadata.seq).toBe(1);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.operation === "PutVectors")
      .map((call) => (call.body as { vectors: { metadata: { seq: number } }[] }).vectors[0]!.metadata.seq);
    expect(seqs).toEqual([1, 1]);
  });

  it("propagates the service's 40KB total-metadata rejection loudly — never truncates a record", async () => {
    const store = await S3VectorsMemoryStore.open({ client: provisioned(), vectorBucketName: BUCKET });
    await expect(store.putExact({ ...RECORD, content: "x".repeat(41_000) })).rejects.toThrow(/exceeds the total limit/);
  });

  it("would have hit the 2KB FILTERABLE cap had the record ridden a filterable key", async () => {
    // The counterfactual, made explicit: the same record, in a bucket whose records index does not
    // declare the blob key non-filterable, is rejected by the service at ~2KB rather than ~40KB.
    // This is why `open` audits the index instead of trusting the write path.
    const misprovisioned = createFakeS3VectorsTransport({
      vectorBucketName: BUCKET,
      indexes: { [RECORDS_INDEX]: { dimension: 1 }, [VECTORS_INDEX]: { dimension: 32, nonFilterableMetadataKeys: [S3_VECTORS_EXACT_BLOB_KEY] } }
    });
    await expect(
      misprovisioned.request("PutVectors", {
        vectorBucketName: BUCKET,
        indexName: RECORDS_INDEX,
        vectors: [{ key: "k", data: { float32: [1] }, metadata: { [S3_VECTORS_RECORD_BLOB_KEY]: "x".repeat(3_000) } }]
      })
    ).rejects.toThrow(/filterable limit/);
  });
});

describe("S3VectorsMemoryStore.list", () => {
  it("sorts by seq, because ListVectors returns keys in ITS order (lexicographic in the fake)", async () => {
    const store = await S3VectorsMemoryStore.open({ client: provisioned(), vectorBucketName: BUCKET });
    // "mem_b" first: lexicographic key order would report mem_a first, so only seq can pass this.
    await store.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await store.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("delete removes the record and its vector row in THIS space, and reports existence honestly", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned();
    const store = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET, embedder });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(await store.vectorSearch({ text: "q", recordIds: [RECORD.id], scopes: ["agent"] })).toMatchObject({ matches: [] });
    expect(await store.delete(RECORD.id)).toBe(false);
  });

  it("re-learns seq at open, so a second store on the same bucket preserves the order", async () => {
    const fake = provisioned();
    const first = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET });
    await first.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await first.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    const second = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET });
    expect((await second.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });
});

describe("S3VectorsMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await S3VectorsMemoryStore.open({ client: recordingClient(), vectorBucketName: BUCKET, embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the transport", async () => {
    const client = recordingClient({}, 16);
    const store = await S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted set down as the GET itself: only admitted keys, in this embedder's space", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient(
      {
        GetVectors: {
          vectors: [{ key: s3VectorsVectorKey(embedder.id!, "a"), metadata: { id: "a", embedder_id: embedder.id, [S3_VECTORS_EXACT_BLOB_KEY]: "[1,0,0]" } }]
        }
      },
      16
    );
    const store = await S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    expect(response?.queryEmbedding.length).toBe(16);
    const get = client.calls.find((call) => call.operation === "GetVectors")!;
    const body = get.body as { indexName: string; keys: string[]; returnMetadata: boolean; returnData: boolean };
    expect(body.keys).toEqual([s3VectorsVectorKey(embedder.id!, "a"), s3VectorsVectorKey(embedder.id!, "b")]);
    expect(body.indexName).toBe(VECTORS_INDEX);
    expect(body.returnMetadata).toBe(true);
    // The native float32 values are never scored, so there is no reason to pay to move them.
    expect(body.returnData).toBe(false);
  });

  it("parses the exact float64 STRING and ignores rows that are malformed or from another space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient(
      {
        GetVectors: {
          vectors: [
            { key: "good", metadata: { id: "a", embedder_id: embedder.id, [S3_VECTORS_EXACT_BLOB_KEY]: "[0.12345678901234568,1]" } },
            { key: "malformed", metadata: { id: "b", embedder_id: embedder.id, [S3_VECTORS_EXACT_BLOB_KEY]: "not json" } },
            { key: "foreign", metadata: { id: "c", embedder_id: "someone-else", [S3_VECTORS_EXACT_BLOB_KEY]: "[1]" } }
          ]
        }
      },
      8
    );
    const store = await S3VectorsMemoryStore.open({ client, vectorBucketName: BUCKET, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
  });

  it("uses QueryVectors only in ann mode, filtering on FILTERABLE keys alone", async () => {
    const embedder = createForgeEmbedder(16);
    const exactClient = recordingClient({}, 16);
    const exactStore = await S3VectorsMemoryStore.open({ client: exactClient, vectorBucketName: BUCKET, embedder });
    await exactStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    expect(exactClient.calls.some((call) => call.operation === "QueryVectors")).toBe(false);

    const annClient = recordingClient({ QueryVectors: { vectors: [], distanceMetric: "cosine" } }, 16);
    const annStore = await S3VectorsMemoryStore.open({
      client: annClient,
      vectorBucketName: BUCKET,
      embedder,
      retrievalMode: "ann",
      annLimit: 5
    });
    await annStore.vectorSearch({ text: "q", recordIds: ["a"], scopes: ["agent"] });
    const body = annClient.calls.find((call) => call.operation === "QueryVectors")!.body as {
      topK: number;
      filter: { $and: unknown[] };
      queryVector: { float32: number[] };
      returnMetadata: boolean;
    };
    expect(body.topK).toBe(5);
    expect(body.queryVector.float32.length).toBe(16);
    expect(body.returnMetadata).toBe(true);
    // `id` and `embedder_id` are FILTERABLE; the blob keys never appear in a filter, which the
    // emulator would reject outright.
    expect(body.filter.$and).toEqual([{ embedder_id: { $eq: embedder.id } }, { id: { $in: ["a"] } }]);
  });

  it("ann mode survives the emulator, whose filter rejects any non-filterable key", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned();
    const store = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET, embedder, retrievalMode: "ann" });
    await store.putExact(RECORD);
    await store.indexVectors();
    const response = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id], scopes: ["agent"] });
    expect(response?.matches.map((match) => match.id)).toEqual([RECORD.id]);
  });
});

describe("S3VectorsMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await S3VectorsMemoryStore.open({ client: recordingClient(), vectorBucketName: BUCKET, embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const fake = provisioned();
    const store = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET, embedder: degrading });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect(fake.vectors(VECTORS_INDEX).size).toBe(0);
  });

  it("writes the exact float64 vector as a non-filterable string beside real native values", async () => {
    const embedder = createForgeEmbedder(32);
    const fake = provisioned(32);
    const store = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const stored = fake.vectors(VECTORS_INDEX).get(s3VectorsVectorKey(embedder.id!, RECORD.id))!;
    expect(stored.float32).toHaveLength(32);
    expect(typeof stored.metadata![S3_VECTORS_EXACT_BLOB_KEY]).toBe("string");
    expect(JSON.parse(stored.metadata![S3_VECTORS_EXACT_BLOB_KEY] as string)).toEqual(stored.float32);
    // The durability half: a second store on the same bucket re-embeds nothing, learned from the
    // KEY PREFIX alone (no metadata read, so no GetVectors grant needed on the listing path).
    const second = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET, embedder });
    expect(await second.indexVectors()).toBe(0);
  });

  it("falls back to the placeholder for native values when the embedder's width differs", async () => {
    const embedder = createForgeEmbedder(4);
    const fake = provisioned(32);
    const store = await S3VectorsMemoryStore.open({ client: fake, vectorBucketName: BUCKET, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const stored = fake.vectors(VECTORS_INDEX).get(s3VectorsVectorKey(embedder.id!, RECORD.id))!;
    // Native values must fit the index; the truth rides in the blob, which keeps its own width.
    expect(stored.float32).toHaveLength(32);
    expect(JSON.parse(stored.metadata![S3_VECTORS_EXACT_BLOB_KEY] as string)).toHaveLength(4);
  });
});

describe("S3VectorsMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists", async () => {
    const store = await S3VectorsMemoryStore.open({ client: recordingClient(), vectorBucketName: BUCKET });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

describe("S3VectorsMemoryStore conformance (FAKE transport — KIT-PASS(FAKE), driver logic only)", () => {
  const EMBEDDER = createForgeEmbedder(32);

  it("meets the full bar against the emulator: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakeS3VectorsTransport>();
    const report = await runMemoryStoreConformance(
      {
        name: "s3-vectors-fake",
        legs: "options",
        create: async (legs, bundle) => {
          // A FRESH emulated bucket per store — a fake that reuses indexes measures yesterday's corpus.
          const fake = provisioned(32);
          const store = await S3VectorsMemoryStore.open({ ...legs, client: fake, vectorBucketName: BUCKET });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted vector by 1e-9 through the fake's LIVE
        // vector map (not the store's API), so a green base arm is provably reading what the
        // backend stores rather than a process-side shadow.
        perturbStoredVector: async (store, recordId) => {
          const fake = fakes.get(store);
          if (fake === undefined) {
            return false;
          }
          const stored = fake.vectors(VECTORS_INDEX).get(s3VectorsVectorKey(EMBEDDER.id ?? "unknown", recordId));
          const blob = stored?.metadata?.[S3_VECTORS_EXACT_BLOB_KEY];
          if (stored === undefined || typeof blob !== "string") {
            return false;
          }
          const vector = JSON.parse(blob) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          stored.metadata![S3_VECTORS_EXACT_BLOB_KEY] = JSON.stringify(vector);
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
