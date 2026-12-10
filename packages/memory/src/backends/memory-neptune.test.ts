import { describe, expect, it } from "vitest";

import { NEPTUNE_STATEMENTS, NeptuneMemoryStore, createNeptuneFetchClient, type NeptuneTransport } from "./memory-neptune.js";
import { createFakeNeptuneTransport, fakeNeptuneRecordKey, fakeNeptuneVectorKey, type FakeNeptuneTransport } from "./memory-neptune-fake.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";

/**
 * THREE EVIDENCE CLASSES IN ONE FILE, each named for what it is:
 *
 *  1. TRANSPORT tests against an injected `fetch` — these DO exercise real request construction:
 *     the form-urlencoded body with `parameters` as a JSON string, the SigV4 Authorization header,
 *     and the documented "200 then an error appended mid-stream" trap. They are the only place that
 *     trap is exercised at all, because the kit replaces the transport.
 *  2. Wiring tests against a canned client — the driver's PURE logic and statement set.
 *  3. THE CONFORMANCE KIT against the in-process emulator (`memory-neptune-fake.ts`) — the full
 *     bar, earning `KIT-PASS(FAKE)`. Every wire shape stays ASSUMED until
 *     `memory-neptune.live.test.ts` buys it against a real cluster.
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

/** A canned client for wiring tests: answers by statement, with defaults so `open()` succeeds
 * against an empty graph. */
function recordingClient(answers: Partial<Record<string, unknown>> = {}): NeptuneTransport & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async openCypher(query: string, parameters?: Record<string, unknown>): Promise<{ results?: unknown[] }> {
      calls.push({ query, ...(parameters !== undefined ? { parameters } : {}) });
      const answer = answers[query];
      return { results: (answer as unknown[]) ?? [] };
    }
  };
}

describe("createNeptuneFetchClient (real request construction against an injected fetch)", () => {
  const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };

  it("posts form-urlencoded with parameters as a JSON STRING — not a nested JSON body", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const client = createNeptuneFetchClient({
      endpoint: "https://cluster.us-east-1.neptune.amazonaws.com:8182",
      region: "us-east-1",
      credentials: CREDENTIALS,
      fetch: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response(JSON.stringify({ results: [{ ok: 1 }] }), { status: 200 });
      }) as unknown as typeof fetch
    });
    await client.openCypher("RETURN $x AS x", { x: 1 });
    expect(seen?.url).toBe("https://cluster.us-east-1.neptune.amazonaws.com:8182/openCypher");
    const headers = seen!.init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/x-www-form-urlencoded");
    const form = new URLSearchParams(seen!.init.body as string);
    expect(form.get("query")).toBe("RETURN $x AS x");
    // A JSON string inside a form field: the documented shape, which is not the obvious guess.
    expect(form.get("parameters")).toBe('{"x":1}');
  });

  it("signs with the documented neptune-db service and keeps :8182 in the signed host", async () => {
    let headers: Record<string, string> = {};
    const client = createNeptuneFetchClient({
      endpoint: "https://cluster.us-east-1.neptune.amazonaws.com:8182",
      region: "us-east-1",
      credentials: CREDENTIALS,
      fetch: (async (_url: string, init: RequestInit) => {
        headers = init.headers as Record<string, string>;
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }) as unknown as typeof fetch
    });
    await client.openCypher(NEPTUNE_STATEMENTS.ping);
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/neptune-db\/aws4_request, /);
    expect(headers.host).toBe("cluster.us-east-1.neptune.amazonaws.com:8182");
    expect(headers.authorization).toContain("SignedHeaders=content-type;host;x-amz-date");
  });

  it("treats a 200 whose body has no results array as a FAILURE — the documented mid-stream trap", async () => {
    const client = createNeptuneFetchClient({
      endpoint: "https://cluster.us-east-1.neptune.amazonaws.com:8182",
      region: "us-east-1",
      credentials: CREDENTIALS,
      // Exactly the documented failure: HTTP 200 is sent first, the error is appended after.
      fetch: (async () =>
        new Response(JSON.stringify({ code: "TimeLimitExceededException", detailedMessage: "query timed out" }), {
          status: 200
        })) as unknown as typeof fetch
    });
    await expect(client.openCypher(NEPTUNE_STATEMENTS.ping)).rejects.toThrow(/200 without a results array/);
  });
});

describe("NeptuneMemoryStore.open", () => {
  it("probes reachability with one trivial statement", async () => {
    const client = recordingClient();
    await NeptuneMemoryStore.open({ client });
    expect(client.calls[0]?.query).toBe(NEPTUNE_STATEMENTS.ping);
  });

  it("REFUSES ann mode — Neptune Database has no vector index, and a scan under an ANN label lies", async () => {
    await expect(
      NeptuneMemoryStore.open({ client: recordingClient(), retrievalMode: "ann" as unknown as "exact" })
    ).rejects.toThrow(/no vector index/);
  });

  it("refuses to open without a transport or endpoint — there is no localhost Neptune", async () => {
    await expect(NeptuneMemoryStore.open({})).rejects.toThrow(/no localhost Neptune/);
  });
});

describe("NeptuneMemoryStore.putExact", () => {
  it("stores the record as a JSON STRING property, with the partition as a parameter not a label", async () => {
    const client = recordingClient();
    const store = await NeptuneMemoryStore.open({ client });
    await store.putExact(RECORD);
    const upsert = client.calls.find((call) => call.query === NEPTUNE_STATEMENTS.upsertRecord)!;
    expect(upsert.parameters?.partition).toBe("omega_memory");
    expect(upsert.parameters?.id).toBe(RECORD.id);
    expect(typeof upsert.parameters?.record).toBe("string");
    expect(JSON.parse(upsert.parameters?.record as string)).toEqual(RECORD);
    // openCypher cannot parameterize a label, so the driver never interpolates one: every statement
    // it can send is a constant.
    expect(Object.values(NEPTUNE_STATEMENTS)).toContain(upsert.query);
  });

  it("takes the seq the GRAPH returns, so coalesce keeps a replaced record in place", async () => {
    const fake = createFakeNeptuneTransport();
    const store = await NeptuneMemoryStore.open({ client: fake });
    await store.putExact({ ...RECORD, id: "mem_b" });
    await store.putExact({ ...RECORD, id: "mem_a" });
    await store.putExact({ ...RECORD, id: "mem_b", content: "amended" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
    expect(fake.records.get(fakeNeptuneRecordKey("omega_memory", "mem_b"))?.seq).toBe(1);
  });
});

describe("NeptuneMemoryStore.list", () => {
  it("sorts by seq, because a MATCH returns the graph's order (id order in the fake)", async () => {
    const fake = createFakeNeptuneTransport();
    const store = await NeptuneMemoryStore.open({ client: fake });
    await store.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await store.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("delete removes the record and its vector node in THIS space, and reports existence honestly", async () => {
    const embedder = createForgeEmbedder(8);
    const fake = createFakeNeptuneTransport();
    const store = await NeptuneMemoryStore.open({ client: fake, embedder });
    await store.putExact(RECORD);
    await store.indexVectors();
    expect(await store.delete(RECORD.id)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(fake.vectors.size).toBe(0);
    expect(await store.delete(RECORD.id)).toBe(false);
  });

  it("re-learns seq at open, so a second store on the same graph preserves the order", async () => {
    const fake = createFakeNeptuneTransport();
    const first = await NeptuneMemoryStore.open({ client: fake });
    await first.putExact({ ...RECORD, id: "mem_b", content: "first inserted" });
    await first.putExact({ ...RECORD, id: "mem_a", content: "second inserted" });
    const second = await NeptuneMemoryStore.open({ client: fake });
    expect((await second.list()).map((record) => record.id)).toEqual(["mem_b", "mem_a"]);
  });

  it("keeps two partitions apart on one cluster", async () => {
    const fake = createFakeNeptuneTransport();
    const alpha = await NeptuneMemoryStore.open({ client: fake, partition: "tenant_alpha" });
    const beta = await NeptuneMemoryStore.open({ client: fake, partition: "tenant_beta" });
    await alpha.putExact(RECORD);
    expect((await alpha.list()).length).toBe(1);
    expect(await beta.list()).toEqual([]);
  });
});

describe("NeptuneMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await NeptuneMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the transport", async () => {
    const client = recordingClient();
    const store = await NeptuneMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted set down as the WHERE ... IN clause, scoped to this embedder", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      [NEPTUNE_STATEMENTS.fetchVectors]: [{ id: "a", exact: "[1,0,0]" }]
    });
    const store = await NeptuneMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 0, 0] }]);
    expect(response?.queryEmbedding.length).toBe(16);
    const fetch = client.calls.find((call) => call.query === NEPTUNE_STATEMENTS.fetchVectors)!;
    expect(fetch.parameters?.ids).toEqual(["a", "b"]);
    expect(fetch.parameters?.embedderId).toBe(embedder.id);
  });

  it("parses the exact float64 STRING and ignores rows that are malformed", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      [NEPTUNE_STATEMENTS.fetchVectors]: [
        { id: "a", exact: "[0.12345678901234568,1]" },
        { id: "b", exact: "not json" }
      ]
    });
    const store = await NeptuneMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
  });

  it("never serves another embedder space's vector, because the space is a matched property", async () => {
    const fake = createFakeNeptuneTransport();
    const first = await NeptuneMemoryStore.open({ client: fake, embedder: createForgeEmbedder(8) });
    await first.putExact(RECORD);
    expect(await first.indexVectors()).toBe(1);
    const other = { id: "another-space", embed: (): number[] => [1, 0, 0, 0, 0, 0, 0, 0] };
    const second = await NeptuneMemoryStore.open({ client: fake, embedder: other });
    expect(await second.vectorSearch({ text: "q", recordIds: [RECORD.id], scopes: ["agent"] })).toMatchObject({ matches: [] });
    // …and it embeds the record afresh into its own space rather than reusing the foreign row.
    expect(await second.indexVectors()).toBe(1);
  });
});

describe("NeptuneMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await NeptuneMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector — a failed model call wearing the right shape", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const fake = createFakeNeptuneTransport();
    const store = await NeptuneMemoryStore.open({ client: fake, embedder: degrading });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(0);
    expect(fake.vectors.size).toBe(0);
  });

  it("writes the exact float64 vector as a string property via one UNWIND batch, and re-embeds nothing on reopen", async () => {
    const embedder = createForgeEmbedder(8);
    const fake = createFakeNeptuneTransport();
    const store = await NeptuneMemoryStore.open({ client: fake, embedder });
    await store.putExact(RECORD);
    expect(await store.indexVectors()).toBe(1);
    const batch = fake.calls.find((call) => call.query === NEPTUNE_STATEMENTS.upsertVectors)!;
    expect((batch.parameters?.rows as unknown[]).length).toBe(1);
    const node = fake.vectors.get(fakeNeptuneVectorKey("omega_memory", embedder.id!, RECORD.id))!;
    expect(JSON.parse(node.exact)).toHaveLength(8);
    const second = await NeptuneMemoryStore.open({ client: fake, embedder });
    expect(await second.indexVectors()).toBe(0);
  });
});

describe("NeptuneMemoryStore capabilities", () => {
  it("advertises an external backend that serves vectors from stored strings, exact only", async () => {
    const store = await NeptuneMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("external");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});

describe("NeptuneMemoryStore conformance (FAKE transport — KIT-PASS(FAKE), driver logic only)", () => {
  const EMBEDDER = createForgeEmbedder(32);

  it("meets the full bar against the emulator: byte-identical, falsifiers red, canary fires, clamp holds", async () => {
    const fakes = new Map<MemoryStore, FakeNeptuneTransport>();
    const report = await runMemoryStoreConformance(
      {
        name: "neptune-fake",
        legs: "options",
        create: async (legs, bundle) => {
          // A FRESH emulated graph per store — a fake that reuses nodes measures yesterday's corpus.
          const fake = createFakeNeptuneTransport();
          const store = await NeptuneMemoryStore.open({ ...legs, client: fake });
          fakes.set(store, fake);
          await seedMemoryStoreExact(store, bundle);
          await store.indexVectors();
          return store;
        },
        // The stored-path falsifier: nudge ONE persisted vector by 1e-9 through the fake's LIVE node
        // map (not the store's API), so a green base arm is provably reading what the backend
        // stores rather than a process-side shadow.
        perturbStoredVector: async (store, recordId) => {
          const fake = fakes.get(store);
          const node = fake?.vectors.get(fakeNeptuneVectorKey("omega_memory", EMBEDDER.id ?? "unknown", recordId));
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
