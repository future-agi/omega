import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Retriever, RetrieverDocument } from "./bm25-retriever.js";
import type { ModelProvider, ModelRequest } from "./types.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";

type Module = typeof import("./query-fusion-retriever.js");
let mod: Module;
// Imported per test so that, before the module exists, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./query-fusion-retriever.js");
});

const doc = (id: string): RetrieverDocument => ({ id, pageContent: `text of ${id}`, metadata: { id } });
const ids = (docs: Array<{ id?: string }>) => docs.map((d) => d.id);

/** A fake provider that records each request and answers with `reply` (text, or a function of the request). */
function fakeProvider(reply: string | ((request: ModelRequest) => unknown) = "variant one\nvariant two\nvariant three"): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const provider = {
    id: "fake-fusion-model",
    supports: ["text"],
    requests,
    async generate(request: ModelRequest) {
      requests.push(request);
      const answer = typeof reply === "function" ? await reply(request) : reply;
      return typeof answer === "string" ? { content: answer } : answer;
    }
  };
  return provider as unknown as ModelProvider & { requests: ModelRequest[] };
}

/** A rank-only source answering from a table of query to document ids; unknown queries answer nothing. */
function ranked(rows: Record<string, string[]>, delayMs = 0): Retriever & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async invoke(query: string) {
      calls.push(query);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return (rows[query] ?? []).map(doc);
    }
  };
}

/** A scored source answering from a table of query to [id, score] pairs. */
function scored(rows: Record<string, Array<[string, number]>>) {
  const calls: string[] = [];
  return {
    calls,
    async invokeWithScores(query: string): Promise<Array<[RetrieverDocument, number]>> {
      calls.push(query);
      return (rows[query] ?? []).map(([id, score]) => [doc(id), score]);
    }
  };
}

const ORIGINAL = "q";

describe("createQueryFusionRetriever", () => {
  it("generates numQueries minus one variants in one model call and searches the original first", async () => {
    const provider = fakeProvider("1. variant one\n2. variant two\n3. variant three");
    const source = ranked({ [ORIGINAL]: ["a"] });
    const retriever = mod.createQueryFusionRetriever({ sources: [source], provider });
    const result = await retriever.retrieve("red shoes");
    expect(provider.requests).toHaveLength(1);
    const request = provider.requests[0]!;
    const content = String(request.messages[0]!.content);
    expect(content).toContain("Generate 3 search queries");
    expect(content).toContain("Query: red shoes");
    expect(request.agent.model).toBe("fake-fusion-model");
    expect(request.tools).toEqual([]);
    expect(request.modalities).toEqual(["text"]);
    expect(result.queries).toEqual(["red shoes", "variant one", "variant two", "variant three"]);
    expect(result.modelCalls).toBe(1);
    expect(source.calls[0]).toBe("red shoes");
    expect(source.calls).toHaveLength(4);
    // A custom model id and numQueries change the request; the query text is substituted verbatim.
    const other = fakeProvider("only variant");
    const custom = mod.createQueryFusionRetriever({ sources: [source], provider: other, model: "custom-model", numQueries: 2 });
    await custom.retrieve("what is $& {count}");
    expect(other.requests[0]!.agent.model).toBe("custom-model");
    expect(String(other.requests[0]!.messages[0]!.content)).toContain("Generate 1 search queries");
    expect(String(other.requests[0]!.messages[0]!.content)).toContain("Query: what is $& {count}");
    expect(mod.QUERY_FUSION_TEMPLATE).toContain("{count}");
    expect(mod.QUERY_FUSION_TEMPLATE).toContain("{query}");
  });

  it("numQueries 1 makes no model call and needs no provider", async () => {
    const source = ranked({ [ORIGINAL]: ["a", "b"] });
    const retriever = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1 });
    const result = await retriever.retrieve(ORIGINAL);
    expect(result.modelCalls).toBe(0);
    expect(result.queries).toEqual([ORIGINAL]);
    expect(ids(result.documents.map((hit) => hit.document))).toEqual(["a", "b"]);
    expect(source.calls).toEqual([ORIGINAL]);
    expect(ids(await retriever.invoke(ORIGINAL))).toEqual(["a", "b"]);
  });

  it("runs every query against every source and returns each document once", async () => {
    const first = ranked({ [ORIGINAL]: ["a", "b"], v1: ["b", "c"], v2: ["a"] });
    const second = scored({ [ORIGINAL]: [["c", 0.9], ["a", 0.5]], v1: [["d", 0.4]], v2: [["b", 0.2]] });
    const provider = fakeProvider("v1\nv2");
    const retriever = mod.createQueryFusionRetriever({ sources: [first, second], provider, numQueries: 3 });
    const result = await retriever.retrieve(ORIGINAL);
    expect(first.calls.slice().sort()).toEqual([ORIGINAL, "v1", "v2"]);
    expect(second.calls.slice().sort()).toEqual([ORIGINAL, "v1", "v2"]);
    const out = ids(result.documents.map((hit) => hit.document));
    expect(out.slice().sort()).toEqual(["a", "b", "c", "d"]);
    expect(new Set(out).size).toBe(out.length);
    // The documents are copies: changing one does not change the next result.
    const again = await retriever.invoke(ORIGINAL);
    again[0]!.metadata.touched = true;
    expect((await retriever.invoke(ORIGINAL))[0]!.metadata.touched).toBeUndefined();
  });

  it("reciprocal_rank sums weight over rrfK plus rank across lists", async () => {
    const a = ranked({ [ORIGINAL]: ["a", "b"], v1: ["b"] });
    const b = scored({ [ORIGINAL]: [["b", 0.9], ["c", 0.5]], v1: [["a", 0.7]] });
    const retriever = mod.createQueryFusionRetriever({
      sources: [a, b], provider: fakeProvider("v1"), numQueries: 2, mode: "reciprocal_rank", weights: [3, 1], rrfK: 1
    });
    const result = await retriever.retrieve(ORIGINAL);
    const byId = new Map(result.documents.map((hit) => [hit.document.id, hit.score]));
    // weights 3:1 normalise to 0.75 and 0.25; rank starts at 1.
    expect(byId.get("a")).toBeCloseTo(0.75 / 2 + 0.25 / 2, 10);
    expect(byId.get("b")).toBeCloseTo(0.75 / 3 + 0.25 / 2 + 0.75 / 2, 10);
    expect(byId.get("c")).toBeCloseTo(0.25 / 3, 10);
    expect(result.documents.map((hit) => hit.document.id)).toEqual(["b", "a", "c"]);
    expect(mod.QUERY_FUSION_MODES).toEqual(["reciprocal_rank", "relative_score", "dist_based_score", "simple"]);
  });

  it("relative_score min-max scales each list, applies weights and divides by the query count", async () => {
    const source = scored({ [ORIGINAL]: [["a", 10], ["b", 6], ["c", 2]], v1: [["b", 5], ["d", 1]] });
    const retriever = mod.createQueryFusionRetriever({ sources: [source], provider: fakeProvider("v1"), numQueries: 2, mode: "relative_score" });
    const result = await retriever.retrieve(ORIGINAL);
    expect(result.documents.map((hit) => [hit.document.id, hit.score])).toEqual([["b", 0.75], ["a", 0.5], ["c", 0], ["d", 0]]);
    // Weights apply per source before the division by the query count.
    const heavy = mod.createQueryFusionRetriever({
      sources: [scored({ [ORIGINAL]: [["a", 2], ["b", 1]] }), scored({ [ORIGINAL]: [["b", 4], ["c", 1]] })],
      numQueries: 1, mode: "relative_score", weights: [1, 3]
    });
    const hits = new Map((await heavy.retrieve(ORIGINAL)).documents.map((hit) => [hit.document.id, hit.score]));
    expect(hits.get("a")).toBeCloseTo(0.25, 10);
    expect(hits.get("b")).toBeCloseTo(0.75, 10);
    expect(hits.get("c")).toBeCloseTo(0, 10);
  });

  it("dist_based_score scales by mean plus or minus three standard deviations", async () => {
    const values = [10, 6, 2];
    const source = scored({ [ORIGINAL]: [["a", 10], ["b", 6], ["c", 2]] });
    const retriever = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1, mode: "dist_based_score" });
    const result = await retriever.retrieve(ORIGINAL);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const std = Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
    const low = mean - 3 * std;
    const high = mean + 3 * std;
    const byId = new Map(result.documents.map((hit) => [hit.document.id, hit.score]));
    for (const [id, value] of [["a", 10], ["b", 6], ["c", 2]] as const) {
      expect(byId.get(id)).toBeCloseTo((value - low) / (high - low), 10);
    }
    expect(byId.get("b")).toBeCloseTo(0.5, 10);
  });

  it("simple keeps each document's highest score", async () => {
    const source = scored({ [ORIGINAL]: [["a", 10], ["b", 6]], v1: [["b", 8], ["c", 1]] });
    const retriever = mod.createQueryFusionRetriever({ sources: [source], provider: fakeProvider("v1"), numQueries: 2, mode: "simple", weights: [5] });
    const result = await retriever.retrieve(ORIGINAL);
    expect(result.documents.map((hit) => [hit.document.id, hit.score])).toEqual([["a", 10], ["b", 8], ["c", 1]]);
  });

  it("a rank-only source is scored from its rank in score modes", async () => {
    const source = ranked({ [ORIGINAL]: ["a", "b", "c", "d"] });
    const retriever = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1, mode: "simple" });
    const result = await retriever.retrieve(ORIGINAL);
    expect(result.documents.map((hit) => [hit.document.id, hit.score])).toEqual([["a", 1], ["b", 0.75], ["c", 0.5], ["d", 0.25]]);
    const relative = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1, mode: "relative_score" });
    const scaled = new Map((await relative.retrieve(ORIGINAL)).documents.map((hit) => [hit.document.id, hit.score]));
    expect(scaled.get("a")).toBeCloseTo(1, 10);
    expect(scaled.get("d")).toBeCloseTo(0, 10);
    expect(scaled.get("b")).toBeCloseTo(2 / 3, 10);
  });

  it("equal scores in one list scale to 1 when positive and 0 otherwise", async () => {
    for (const mode of ["relative_score", "dist_based_score"] as const) {
      const positive = mod.createQueryFusionRetriever({ sources: [scored({ [ORIGINAL]: [["a", 3], ["b", 3]] })], numQueries: 1, mode });
      expect((await positive.retrieve(ORIGINAL)).documents.map((hit) => hit.score)).toEqual([1, 1]);
      const zero = mod.createQueryFusionRetriever({ sources: [scored({ [ORIGINAL]: [["a", 0], ["b", 0]] })], numQueries: 1, mode });
      expect((await zero.retrieve(ORIGINAL)).documents.map((hit) => hit.score)).toEqual([0, 0]);
      const negative = mod.createQueryFusionRetriever({ sources: [scored({ [ORIGINAL]: [["a", -2], ["b", -2]] })], numQueries: 1, mode });
      expect((await negative.retrieve(ORIGINAL)).documents.map((hit) => hit.score)).toEqual([0, 0]);
    }
  });

  it("ties keep first-seen query and source order whatever the completion order", async () => {
    const slow = ranked({ [ORIGINAL]: ["slow-doc"], v1: ["slow-variant"] }, 30);
    const fast = ranked({ [ORIGINAL]: ["fast-doc"], v1: ["fast-variant"] }, 0);
    const retriever = mod.createQueryFusionRetriever({ sources: [slow, fast], provider: fakeProvider("v1"), numQueries: 2 });
    const result = await retriever.retrieve(ORIGINAL);
    // Equal reciprocal-rank scores: ordered by query, then by source, not by which call finished first.
    expect(result.documents.map((hit) => hit.document.id)).toEqual(["slow-doc", "fast-doc", "slow-variant", "fast-variant"]);
  });

  it("strips numbering, blanks and duplicates from capped model output and falls back to the original when none remain", async () => {
    const source = ranked({});
    const output = [
      "```",
      "1. running shoes", "", "2) RED SHOES", "- Running Shoes", "* trail shoes",
      "x".repeat(1_001), "3. extra one", "4. fourth one", "```"
    ].join("\n");
    const retriever = mod.createQueryFusionRetriever({ sources: [source], provider: fakeProvider(output) });
    const result = await retriever.retrieve("red shoes");
    expect(result.queries).toEqual(["red shoes", "running shoes", "trail shoes", "extra one"]);
    // Output is cut at 16,000 characters before it is parsed, so a late line is not seen.
    const late = mod.createQueryFusionRetriever({ sources: [source], provider: fakeProvider(`${"\n".repeat(16_000)}late query`) });
    expect((await late.retrieve("red shoes")).queries).toEqual(["red shoes"]);
    const empty = mod.createQueryFusionRetriever({ sources: [source], provider: fakeProvider("") });
    const none = await empty.retrieve("red shoes");
    expect(none.queries).toEqual(["red shoes"]);
    expect(none.modelCalls).toBe(1);
    const duplicates = mod.createQueryFusionRetriever({ sources: [source], provider: fakeProvider("red shoes\nRED SHOES  ") });
    expect((await duplicates.retrieve("red shoes")).queries).toEqual(["red shoes"]);
  });

  it("queryFusionStoreSource returns cosine scores from similaritySearchWithScore", async () => {
    const embed = (text: string) => [text.includes("cancel") ? 1 : 0, text.includes("refund") ? 1 : 0, 0.1];
    const embedder = { dimensions: 3, embedBatch: async (texts: string[]) => texts.map(embed) };
    const store = new InMemoryVectorStore({ embedder });
    const docs: Doc[] = [
      { id: "cancel", pageContent: "cancel a plan", metadata: { kind: "billing" } },
      { id: "refund", pageContent: "refund a payment", metadata: { kind: "billing" } },
      { id: "other", pageContent: "something else", metadata: { kind: "misc" } }
    ];
    await store.addDocuments(docs);
    const source = mod.queryFusionStoreSource(store);
    const hits = await source.invokeWithScores("cancel");
    const direct = await store.similaritySearchWithScore("cancel", 10);
    expect(hits.map(([d, s]) => [d.id, s])).toEqual(direct.map(([d, s]) => [d.id, s]));
    expect(hits).toHaveLength(3);
    const limited = await mod.queryFusionStoreSource(store, { k: 1, filter: { kind: "billing" } }).invokeWithScores("refund");
    expect(limited).toHaveLength(1);
    expect(limited[0]![0].id).toBe("refund");
    expect(limited[0]![1]).toBeGreaterThan(0.9);
    for (const k of [0, 201, 1.5, "3"]) {
      expect(() => mod.queryFusionStoreSource(store, { k } as never)).toThrow(mod.QueryFusionError);
    }
    expect(() => mod.queryFusionStoreSource({} as never)).toThrow(mod.QueryFusionError);
    // As a source it takes part in fusion.
    const retriever = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1, mode: "simple" });
    expect((await retriever.retrieve("cancel")).documents[0]!.document.id).toBe("cancel");
  });

  it("a model failure, source failure or invalid source result rejects with a payload-free code and no cause", async () => {
    const secret = "secret-query-text";
    const rejected = async (retriever: { retrieve(query: string): Promise<unknown> }) =>
      (await retriever.retrieve(secret).catch((e: unknown) => e)) as InstanceType<Module["QueryFusionError"]>;
    const throwing = fakeProvider(() => { throw new Error(`boom ${secret}`); });
    const modelError = await rejected(mod.createQueryFusionRetriever({ sources: [ranked({})], provider: throwing }));
    expect(modelError).toBeInstanceOf(mod.QueryFusionError);
    expect(modelError.code).toBe("model_failed");
    expect(modelError.calls).toBe(1);
    expect(modelError.cause).toBeUndefined();
    expect(modelError.message).not.toContain("boom");
    expect(modelError.message).not.toContain(secret);
    const noText = await rejected(mod.createQueryFusionRetriever({ sources: [ranked({})], provider: fakeProvider(() => ({ content: 5 })) }));
    expect(noText.code).toBe("model_failed");

    const broken: Retriever = { invoke: async () => { throw new Error(`down ${secret}`); } };
    const sourceError = await rejected(mod.createQueryFusionRetriever({ sources: [ranked({}), broken], numQueries: 1 }));
    expect(sourceError.code).toBe("retriever_failed");
    expect(sourceError.source).toBe(1);
    expect(sourceError.cause).toBeUndefined();
    expect(sourceError.message).not.toContain("down");
    expect(sourceError.message).not.toContain(secret);

    const bad: Array<[string, unknown]> = [
      ["not a list", { nope: true }],
      ["too many", Array.from({ length: 1_001 }, (_, i) => doc(`d${i}`))],
      ["not a document", [42]],
      ["no text", [{ id: "x", metadata: {} }]],
      ["metadata is not data", [{ pageContent: "t", metadata: { when: new Date(0) } }]]
    ];
    for (const [label, value] of bad) {
      const source: Retriever = { invoke: async () => value as RetrieverDocument[] };
      const error = await rejected(mod.createQueryFusionRetriever({ sources: [ranked({}), source], numQueries: 1 }));
      expect(error.code, label).toBe("invalid_result");
      expect(error.source, label).toBe(1);
      expect(error.cause).toBeUndefined();
    }
    for (const score of [Number.NaN, Number.POSITIVE_INFINITY, "1" as unknown as number]) {
      const source = { invokeWithScores: async () => [[doc("x"), score]] as Array<[RetrieverDocument, number]> };
      const error = await rejected(mod.createQueryFusionRetriever({ sources: [source], numQueries: 1 }));
      expect(error.code).toBe("invalid_result");
      expect(error.source).toBe(0);
    }
    const notPair = { invokeWithScores: async () => [doc("x")] as unknown as Array<[RetrieverDocument, number]> };
    expect((await rejected(mod.createQueryFusionRetriever({ sources: [notPair], numQueries: 1 }))).code).toBe("invalid_result");
  });

  it("rejects out-of-range numQueries, k, weights, rrfK, mode, template and a blank or over-long query", async () => {
    const source = ranked({});
    const provider = fakeProvider();
    const create = (extra: Record<string, unknown>) => () => mod.createQueryFusionRetriever({ sources: [source], provider, ...extra } as never);
    const invalidOption = (build: () => unknown) => {
      try {
        build();
      } catch (error) {
        expect(error).toBeInstanceOf(mod.QueryFusionError);
        expect((error as InstanceType<Module["QueryFusionError"]>).code).toBe("invalid_option");
        return;
      }
      throw new Error("expected an invalid_option error");
    };
    for (const numQueries of [0, 11, 1.5, "4", Number.NaN, null]) invalidOption(create({ numQueries }));
    for (const k of [0, 201, 1.5, "10", null]) invalidOption(create({ k }));
    for (const weights of [[1, 1], [-1], [0], [Number.NaN], "x", [Number.POSITIVE_INFINITY], [undefined]]) invalidOption(create({ weights }));
    for (const rrfK of [-1, 1_001, Number.NaN, Number.POSITIVE_INFINITY, "60", null]) invalidOption(create({ rrfK }));
    for (const mode of ["foo", "", "RRF", 1, null]) invalidOption(create({ mode }));
    for (const template of ["no placeholder", 5, "", "{count} only"]) invalidOption(create({ template }));
    for (const model of ["", "  ", 5]) invalidOption(create({ model }));
    for (const signal of ["abort", {}, null]) invalidOption(create({ signal }));
    for (const sources of [[], Array.from({ length: 17 }, () => source), "x", null, [{}], [{ invoke: "no" }], [null]]) invalidOption(create({ sources }));
    invalidOption(() => mod.createQueryFusionRetriever({ sources: [source] }));
    invalidOption(() => mod.createQueryFusionRetriever({ sources: [source], provider: {} as never }));
    invalidOption(() => mod.createQueryFusionRetriever(null as never));
    expect(create({ numQueries: 10, k: 200, rrfK: 0, weights: [0.5], mode: "simple", template: "{count} {query}" })).not.toThrow();
    expect(create({ rrfK: 1_000, k: 1 })).not.toThrow();
    const retriever = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1 });
    for (const query of ["", "   ", "x".repeat(8_001), 5, null] as unknown[]) {
      await expect(retriever.retrieve(query as string)).rejects.toMatchObject({ code: "invalid_query" });
      await expect(retriever.invoke(query as string)).rejects.toMatchObject({ code: "invalid_query" });
    }
    await expect(retriever.retrieve("x".repeat(8_000))).resolves.toBeDefined();
    expect(source.calls).toHaveLength(1);
  });

  it("ignores options inherited from an Object.create base", async () => {
    const source = ranked({ [ORIGINAL]: ["a", "b", "c"] });
    const provider = fakeProvider("v1");
    expect(() => mod.createQueryFusionRetriever(Object.create({ sources: [source], numQueries: 1 }))).toThrow(mod.QueryFusionError);
    // Inherited numQueries, k and mode are ignored: the defaults (4 queries, k 10) apply.
    const options = Object.assign(Object.create({ numQueries: 1, k: 1, mode: "simple", weights: [0], rrfK: -5, template: "bad" }), { sources: [source], provider });
    const retriever = mod.createQueryFusionRetriever(options);
    const result = await retriever.retrieve(ORIGINAL);
    expect(provider.requests).toHaveLength(1);
    expect(String(provider.requests[0]!.messages[0]!.content)).toContain("Generate 3 search queries");
    expect(result.documents).toHaveLength(3);
    // A source whose invoke is inherited is not a source.
    const inheritedInvoke = Object.create({ invoke: async () => [] });
    expect(() => mod.createQueryFusionRetriever({ sources: [inheritedInvoke], numQueries: 1 })).toThrow(mod.QueryFusionError);
    // An accessor is not read.
    let read = false;
    const accessor = { sources: [source] } as Record<string, unknown>;
    Object.defineProperty(accessor, "numQueries", { enumerable: true, get() { read = true; return 1; } });
    expect(() => mod.createQueryFusionRetriever(accessor as never)).toThrow(mod.QueryFusionError);
    expect(read).toBe(false);
  });

  it("an aborted signal stops before the next model or source call", async () => {
    const source = ranked({ [ORIGINAL]: ["a"] });
    const provider = fakeProvider();
    const reason = new Error("stop now");
    const early = mod.createQueryFusionRetriever({ sources: [source], provider });
    await expect(early.retrieve(ORIGINAL, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(provider.requests).toHaveLength(0);
    expect(source.calls).toHaveLength(0);

    const controller = new AbortController();
    const aborting = fakeProvider(() => { controller.abort(reason); return "v1"; });
    const midModel = mod.createQueryFusionRetriever({ sources: [source], provider: aborting });
    await expect(midModel.retrieve(ORIGINAL, { signal: controller.signal })).rejects.toBe(reason);
    expect(source.calls).toHaveLength(0);

    const optionController = new AbortController();
    const optioned = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1, signal: optionController.signal });
    optionController.abort(reason);
    await expect(optioned.retrieve(ORIGINAL)).rejects.toBe(reason);
    expect(source.calls).toHaveLength(0);

    const midSource = new AbortController();
    const stopper: Retriever = { invoke: vi.fn(async () => { midSource.abort(reason); return [doc("a")]; }) };
    const after = mod.createQueryFusionRetriever({ sources: [stopper], numQueries: 1 });
    await expect(after.retrieve(ORIGINAL, { signal: midSource.signal })).rejects.toBe(reason);
  });

  it("huge finite scores fuse to finite scores in relative_score and dist_based_score", async () => {
    for (const mode of ["relative_score", "dist_based_score"] as const) {
      for (const big of [1e308, 1e160]) {
        const label = `${mode} ${big}`;
        const source = scored({ [ORIGINAL]: [["a", big], ["b", -big]] });
        const retriever = mod.createQueryFusionRetriever({ sources: [source], numQueries: 1, mode });
        const result = await retriever.retrieve(ORIGINAL);
        expect(result.documents.map((hit) => hit.document.id), label).toEqual(["a", "b"]);
        for (const hit of result.documents) expect(Number.isFinite(hit.score), label).toBe(true);
        const [top, bottom] = result.documents.map((hit) => hit.score);
        if (mode === "relative_score") {
          expect(top, label).toBe(1);
          expect(bottom, label).toBe(0);
        } else {
          expect(top, label).toBeCloseTo(2 / 3, 10);
          expect(bottom, label).toBeCloseTo(1 / 3, 10);
        }
      }
    }
  });

  it("a getter that throws in a source result rejects with a payload-free invalid_result", async () => {
    const secret = "secret-getter-text";
    const list: unknown[] = [];
    Object.defineProperty(list, 0, { enumerable: true, configurable: true, get() { throw new Error(`leak ${secret}`); } });
    const item: Record<string, unknown> = { id: "x", metadata: {} };
    Object.defineProperty(item, "pageContent", { enumerable: true, configurable: true, get() { throw new Error(`leak ${secret}`); } });
    for (const [label, value] of [["list index", list], ["document field", [item]]] as Array<[string, unknown]>) {
      const source: Retriever = { invoke: async () => value as RetrieverDocument[] };
      const retriever = mod.createQueryFusionRetriever({ sources: [ranked({}), source], numQueries: 1 });
      const error = (await retriever.retrieve(ORIGINAL).catch((e: unknown) => e)) as InstanceType<Module["QueryFusionError"]>;
      expect(error, label).toBeInstanceOf(mod.QueryFusionError);
      expect(error.code, label).toBe("invalid_result");
      expect(error.source, label).toBe(1);
      expect(error.cause, label).toBeUndefined();
      expect(error.message, label).not.toContain("leak");
      expect(error.message, label).not.toContain(secret);
    }
  });


  it("refuses a template over 16,000 characters", () => {
    const build = (template: string) => () => mod.createQueryFusionRetriever({ sources: [ranked({})], provider: fakeProvider(), template });
    expect(build(`${"x".repeat(16_000 - "{query}".length)}{query}`)).not.toThrow();
    let caught: unknown;
    try {
      build(`${"x".repeat(16_000)}{query}`)();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(mod.QueryFusionError);
    expect((caught as InstanceType<Module["QueryFusionError"]>).code).toBe("invalid_option");
  });
});
