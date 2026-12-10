import { describe, expect, it } from "vitest";

import {
  NEPTUNE_ANALYTICS_STATEMENTS,
  NeptuneAnalyticsMemoryStore,
  createNeptuneAnalyticsFetchClient,
  type NeptuneAnalyticsTransport
} from "./memory-neptune-analytics.js";
import {
  createFakeNeptuneAnalyticsTransport,
  fakeAnalyticsVectorKey,
  type FakeNeptuneAnalyticsTransport
} from "./memory-neptune-analytics-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * THREE EVIDENCE CLASSES IN ONE FILE:
 *
 *  1. TRANSPORT tests against an injected `fetch` — real request construction: the JSON body with
 *     `language: "OPEN_CYPHER"` and `parameters` as a REAL nested object (the opposite of Neptune
 *     Database), the graph-prefixed host, and the `graphIdentifier` header being SIGNED.
 *  2. Wiring tests against a canned client — the driver's PURE logic and statement set.
 *  3. THE CONFORMANCE KIT against the in-process emulator, earning `KIT-PASS(FAKE)`. Every wire
 *     shape stays ASSUMED until `memory-neptune-analytics.live.test.ts` buys it against a real graph.
 */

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

interface Call {
  readonly query: string;
  readonly parameters?: Record<string, unknown>;
}

function recordingClient(answers: Partial<Record<string, unknown>> = {}): NeptuneAnalyticsTransport & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async executeQuery(query: string, parameters?: Record<string, unknown>): Promise<{ results?: unknown[] }> {
      calls.push({ query, ...(parameters !== undefined ? { parameters } : {}) });
      return { results: (answers[query] as unknown[]) ?? [] };
    }
  };
}

describe("createNeptuneAnalyticsFetchClient (real request construction against an injected fetch)", () => {
  const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };

  it("posts JSON to the graph-prefixed host with OPEN_CYPHER and parameters as a real object", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = createNeptuneAnalyticsFetchClient({
      graphIdentifier: "g-0123456789",
      region: "us-east-2",
      credentials: CREDENTIALS,
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }) as unknown as typeof fetch
    });
    await client.executeQuery("RETURN $x AS x", { x: 1 });
    expect(seen?.url).toBe("https://g-0123456789.us-east-2.neptune-graph.amazonaws.com/queries");
    const body = JSON.parse(seen!.init.body as string) as { query: string; language: string; parameters: unknown };
    expect(body.query).toBe("RETURN $x AS x");
    expect(body.language).toBe("OPEN_CYPHER");
    // A nested JSON object, NOT a JSON string in a form field — the opposite of Neptune Database.
    expect(body.parameters).toEqual({ x: 1 });
  });

  it("signs with neptune-graph and includes graphIdentifier in the signed header set", async () => {
    let headers: Record<string, string> = {};
    const client = createNeptuneAnalyticsFetchClient({
      graphIdentifier: "g-0123456789",
      region: "us-east-2",
      credentials: CREDENTIALS,
      fetch: (async (_url: string, init: RequestInit) => {
        headers = init.headers as Record<string, string>;
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }) as unknown as typeof fetch
    });
    await client.executeQuery(NEPTUNE_ANALYTICS_STATEMENTS.ping);
    expect(headers.authorization).toMatch(/Credential=AKIDEXAMPLE\/\d{8}\/us-east-2\/neptune-graph\/aws4_request, /);
    expect(headers.graphIdentifier).toBe("g-0123456789");
    // graphIdentifier is not an x-amz-* header, so it is signed only because the driver names it.
    expect(headers.authorization).toContain("SignedHeaders=content-type;graphidentifier;host;x-amz-date");
  });
});

describe("NeptuneAnalyticsMemoryStore.open", () => {
  it("probes reachability with one trivial statement", async () => {
    const client = recordingClient();
    await NeptuneAnalyticsMemoryStore.open({ client });
    expect(client.calls[0]?.query).toBe(NEPTUNE_ANALYTICS_STATEMENTS.ping);
  });

  it("refuses ann mode without vectorDimensions — the graph's width is not readable from the data plane", async () => {
    await expect(NeptuneAnalyticsMemoryStore.open({ client: recordingClient(), retrievalMode: "ann" })).rejects.toThrow(
      /needs vectorDimensions/
    );
  });

  it("refuses to open without a transport or graph identifier", async () => {
    await expect(NeptuneAnalyticsMemoryStore.open({})).rejects.toThrow(/no localhost Neptune Analytics/);
  });
});

describe("NeptuneAnalyticsMemoryStore records", () => {
  it("stores the record as a JSON STRING property and sends only constant statements", async () => {
    const client = recordingClient();
    const store = await NeptuneAnalyticsMemoryStore.open({ client });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.upsertRecord)!;
    expect(JSON.parse(upsert.parameters?.record as string)).toEqual(RECORD);
    for (const call of client.calls) {
      expect(Object.values(NEPTUNE_ANALYTICS_STATEMENTS)).toContain(call.query);
    }
  });

  it("sorts by seq, because a MATCH returns the graph's order (id order in the fake)", async () => {
    const fake = createFakeNeptuneAnalyticsTransport();
    const store = await NeptuneAnalyticsMemoryStore.open({ client: fake });
    await store.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await store.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("delete removes the record and its vector node, and reports existence honestly", async () => {
    const fake = createFakeNeptuneAnalyticsTransport();
    const store = await NeptuneAnalyticsMemoryStore.open({ client: fake, embedder: createForgeEmbedder(8) });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(fake.vectors.size).toBe(0);
    expect(await store.delete(RECORD.id)).toBe(false);
  });

  it("re-learns seq at open, so a second store on the same graph preserves the order", async () => {
    const fake = createFakeNeptuneAnalyticsTransport();
    const first = await NeptuneAnalyticsMemoryStore.open({ client: fake });
    await first.putExact({ ...RECORD, id: "mem_b" });
    await first.putExact({ ...RECORD, id: "mem_a" });
    const second = await NeptuneAnalyticsMemoryStore.open({ client: fake });
    expect((await second.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });
});

describe("NeptuneAnalyticsMemoryStore.indexVectors", () => {
  it("writes only the exact STRING in exact mode — the native index is untouched", async () => {
    const fake = createFakeNeptuneAnalyticsTransport({ vectorDimension: 8 });
    const store = await NeptuneAnalyticsMemoryStore.open({ client: fake, embedder: createForgeEmbedder(8) });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    expect(fake.calls.some((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.upsertNativeVectors)).toBe(false);
    const node = [...fake.vectors.values()][0]!;
    expect(JSON.parse(node.exact)).toHaveLength(8);
    expect(node.embedding).toBeUndefined();
  });

  it("writes the native embedding in ann mode, in a SEPARATE statement from the property write", async () => {
    const fake = createFakeNeptuneAnalyticsTransport({ vectorDimension: 8 });
    const store = await NeptuneAnalyticsMemoryStore.open({
      client: fake,
      embedder: createForgeEmbedder(8),
      retrievalMode: "ann",
      vectorDimensions: 8
    });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const property = fake.calls.findIndex((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.upsertVectors);
    const native = fake.calls.findIndex((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.upsertNativeVectors);
    // Vector upserts are documented as non-atomic and non-isolated, so they are never chained onto
    // another mutation: two statements, property write first.
    expect(property).toBeGreaterThanOrEqual(0);
    expect(native).toBeGreaterThan(property);
    expect([...fake.vectors.values()][0]!.embedding).toHaveLength(8);
  });

  it("skips the native write when the embedder's width differs from the graph's fixed dimension", async () => {
    // One index per graph at one fixed width: a second embedder space simply cannot be native.
    const fake = createFakeNeptuneAnalyticsTransport({ vectorDimension: 8 });
    const store = await NeptuneAnalyticsMemoryStore.open({
      client: fake,
      embedder: createForgeEmbedder(4),
      retrievalMode: "ann",
      vectorDimensions: 8
    });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    expect(fake.calls.some((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.upsertNativeVectors)).toBe(false);
    // …and the truth still rides in the string, at its own width.
    expect(JSON.parse([...fake.vectors.values()][0]!.exact)).toHaveLength(4);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const fake = createFakeNeptuneAnalyticsTransport();
    const store = await NeptuneAnalyticsMemoryStore.open({ client: fake, embedder: degrading });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect(fake.vectors.size).toBe(0);
  });

  it("is a no-op without an embedder", async () => {
    const store = await NeptuneAnalyticsMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });
});

describe("NeptuneAnalyticsMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await NeptuneAnalyticsMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the transport", async () => {
    const client = recordingClient();
    const store = await NeptuneAnalyticsMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("fetches by admitted id in exact mode, never calling the vector procedure", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({ [NEPTUNE_ANALYTICS_STATEMENTS.fetchVectors]: [{ id: "a", exact: "[1,0,0]" }] });
    const store = await NeptuneAnalyticsMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    expect(client.calls.some((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding)).toBe(false);
    const fetch = client.calls.find((call) => call.query === NEPTUNE_ANALYTICS_STATEMENTS.fetchVectors)!;
    expect(fetch.parameters?.ids).toEqual(["a", "b"]);
  });

  it("uses topK.byEmbedding in ann mode — the CURRENT dotted name, not the deprecated spelling", async () => {
    const fake = createFakeNeptuneAnalyticsTransport({ vectorDimension: 8 });
    const store = await NeptuneAnalyticsMemoryStore.open({
      client: fake,
      embedder: createForgeEmbedder(8),
      retrievalMode: "ann",
      vectorDimensions: 8,
      annLimit: 5
    });
    await store.putExact(RECORD);
    await store.indexVectors();
    const response = await store.vectorSearch({ text: "supplier", recordIds: [RECORD.id], scopes: ["agent"] });
    expect(response?.matches.map((match) => match.id)).toEqual([RECORD.id]);
    const call = fake.calls.find((entry) => entry.query === NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding)!;
    expect(call.parameters?.topK).toBe(5);
    expect(NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding).toContain("neptune.algo.vectors.topK.byEmbedding");
    expect(NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding).not.toContain("topKByEmbedding");
  });

  it("re-checks partition and space on ann results, because the procedure searches the WHOLE graph", async () => {
    const fake = createFakeNeptuneAnalyticsTransport({ vectorDimension: 8 });
    const embedder = createForgeEmbedder(8);
    const alpha = await NeptuneAnalyticsMemoryStore.open({
      client: fake,
      partition: "tenant_alpha",
      embedder,
      retrievalMode: "ann",
      vectorDimensions: 8
    });
    const beta = await NeptuneAnalyticsMemoryStore.open({
      client: fake,
      partition: "tenant_beta",
      embedder,
      retrievalMode: "ann",
      vectorDimensions: 8
    });
    await alpha.putExact({ ...RECORD, id: "alpha_record" });
    await beta.putExact({ ...RECORD, id: "beta_record" });
    await alpha.indexVectors();
    await beta.indexVectors();
    // The emulator's topK is not partition-aware and returns both nodes; only the driver's re-check
    // keeps beta's row out of alpha's answer.
    const raw = await fake.executeQuery(NEPTUNE_ANALYTICS_STATEMENTS.topKByEmbedding, {
      embedding: await embedder.embed("supplier", "query"),
      topK: 64
    });
    expect(raw.results!.length).toBe(2);
    const served = await alpha.vectorSearch({ text: "supplier", recordIds: ["alpha_record", "beta_record"], scopes: ["agent"] });
    expect(served?.matches.map((match) => match.id)).toEqual(["alpha_record"]);
  });

  it("parses the exact float64 STRING and ignores rows that are malformed", async () => {
    const client = recordingClient({
      [NEPTUNE_ANALYTICS_STATEMENTS.fetchVectors]: [
        { id: "a", exact: "[0.12345678901234568,1]" },
        { id: "b", exact: "not json" }
      ]
    });
    const store = await NeptuneAnalyticsMemoryStore.open({ client, embedder: createForgeEmbedder(8) });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
  });
});

describe("NeptuneAnalyticsMemoryStore capabilities", () => {
  it("advertises an external backend serving vectors, exact by default", async () => {
    const store = await NeptuneAnalyticsMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("external");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

describe("NeptuneAnalyticsMemoryStore conformance (FAKE transport — KIT-PASS(FAKE), driver logic only)", () => {
  const EMBEDDER = createForgeEmbedder(32);

  it("meets the full bar against the emulator: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakeNeptuneAnalyticsTransport>();
    const report = await runMemoryStoreConformance(
      {
        name: "neptune-analytics-fake",
        legs: "options",
        create: async (legs, bundle) => {
          const fake = createFakeNeptuneAnalyticsTransport({ vectorDimension: 32 });
          const store = await NeptuneAnalyticsMemoryStore.open({ ...legs, client: fake });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        perturbStoredVector: async (store, recordId) => {
          const fake = fakes.get(store);
          const node = fake?.vectors.get(fakeAnalyticsVectorKey("omega_memory", EMBEDDER.id ?? "unknown", recordId));
          if (node === undefined) {
            return false;
          }
          const vector = JSON.parse(node.exact) as number[];
          vector[0] = (vector[0] ?? 0) + 1e-9;
          node.exact = JSON.stringify(vector);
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
