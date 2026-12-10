import { beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";
import type { Retriever, RetrieverDocument } from "./bm25-retriever.js";

type Module = typeof import("./query-transform-retrievers.js");
let mod: Module;
// Imported per test so that, before the module exists, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./query-transform-retrievers.js");
});

/** Five concept axes; unknown words embed to nothing. Deterministic and offline. */
const CONCEPTS: Record<string, number[]> = {
  cancel: [1, 0, 0, 0, 0], subscription: [1, 0, 0, 0, 0], billing: [0.8, 0, 0, 0, 0],
  refund: [0, 1, 0, 0, 0], refunds: [0, 1, 0, 0, 0], money: [0, 0.6, 0, 0, 0],
  password: [0, 0, 1, 0, 0], reset: [0, 0, 1, 0, 0],
  ship: [0, 0, 0, 1, 0], orders: [0, 0, 0, 1, 0],
  plan: [0, 0, 0, 0, 1], stop: [0, 0, 0, 0, 1], pricing: [0, 0, 0, 0, 0.5]
};
const embedder = {
  dimensions: 5,
  embedBatch: vi.fn(async (texts: string[]) => texts.map(text => (text.toLowerCase().match(/[a-z]+/g) ?? [])
    .reduce((sum, word) => sum.map((value, axis) => value + (CONCEPTS[word]?.[axis] ?? 0)), [0, 0, 0, 0, 0])))
};
const corpus: Doc[] = [
  { id: "plans", pageContent: "Compare plan pricing and stop or change a plan.", metadata: {} },
  { id: "cancel", pageContent: "Cancel a subscription at any time from Billing.", metadata: {} },
  { id: "refunds", pageContent: "Refunds are issued within 14 days.", metadata: {} },
  { id: "password", pageContent: "Reset a password from Settings.", metadata: {} },
  { id: "shipping", pageContent: "Orders ship within two days.", metadata: {} }
];
async function store(): Promise<InMemoryVectorStore> {
  const result = new InMemoryVectorStore({ embedder });
  await result.addDocuments(corpus);
  return result;
}
const ids = (docs: RetrieverDocument[]) => docs.map(doc => doc.id);
function table(rows: Record<string, string[]>): Retriever & { invoke: ReturnType<typeof vi.fn> } {
  return { invoke: vi.fn(async (query: string) => (rows[query] ?? []).map(id => ({ id, pageContent: id, metadata: {} }))) };
}

describe("createHydeRetriever", () => {
  it("finds a document the raw question misses by searching with the hypothetical passage", async () => {
    const vectorStore = await store();
    const question = "How do I stop paying every month?";
    expect(ids(await vectorStore.similaritySearch(question, 1))).not.toContain("cancel");
    const provider = scriptedModel({ turns: ["To cancel a subscription, open Billing and choose Cancel."] });
    const result = await mod.createHydeRetriever({ vectorStore, provider, k: 1 }).retrieve(question);
    expect(ids(result.documents)).toEqual(["cancel"]);
    expect(result.generated).toEqual(["To cancel a subscription, open Billing and choose Cancel."]);
    expect(result.modelCalls).toBe(1);
    expect(provider.requests[0]!.messages[0]!.content).toContain(question);
  });

  it("merges N hypotheses by reciprocal rank fusion and deduplicates by id", async () => {
    const vectorStore = await store();
    const provider = scriptedModel({ turns: ["Cancel the subscription in Billing.", "Refunds and cancel subscription."] });
    const docs = await mod.createHydeRetriever({ vectorStore, provider, hypotheses: 2, k: 3, fetchK: 2 }).invoke("How do I quit?");
    // cancel is rank 1 in both searches; plans (search 1, rank 2) ties refunds (search 2, rank 2) and was seen first.
    expect(ids(docs)).toEqual(["cancel", "plans", "refunds"]);
    expect(new Set(ids(docs)).size).toBe(docs.length);
    expect(provider.calls).toBe(2);
  });

  it("supports max-score merging, includeQuery first, and honours k", async () => {
    const vectorStore = await store();
    const provider = scriptedModel({ turns: ["Reset a password."] });
    const result = await mod.createHydeRetriever({ vectorStore, provider, merge: "max", includeQuery: true, k: 2 }).retrieve("stop my plan");
    expect(ids(result.documents)).toEqual(["plans", "password"]);
    expect(result.documents).toHaveLength(2);
  });

  it("retries empty and duplicate passages until maxCalls, then uses what arrived", async () => {
    const vectorStore = await store();
    const provider = scriptedModel({ turns: ["", "Cancel in Billing.", "cancel in billing.", "Refunds."] });
    const result = await mod.createHydeRetriever({ vectorStore, provider, hypotheses: 3, maxCalls: 3 }).retrieve("quit?");
    expect(provider.calls).toBe(3);
    expect(result.generated).toEqual(["Cancel in Billing."]);
    expect(result.modelCalls).toBe(3);
  });

  it("rejects with empty_output after exactly maxCalls empty replies", async () => {
    const provider = scriptedModel({ turns: ["", " ", "\n", "never"] });
    const error = await mod.createHydeRetriever({ vectorStore: await store(), provider, maxCalls: 3 }).invoke("quit?").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(mod.QueryTransformError);
    expect(error).toMatchObject({ code: "empty_output", transform: "hyde", calls: 3 });
    expect(provider.calls).toBe(3);
  });

  it("validates hypotheses, k, maxCalls and the template", async () => {
    const vectorStore = await store();
    const provider = scriptedModel({ turns: ["x"] });
    expect(() => mod.createHydeRetriever({ vectorStore, provider, hypotheses: 6 })).toThrow(TypeError);
    expect(() => mod.createHydeRetriever({ vectorStore, provider, hypotheses: 0 })).toThrow(TypeError);
    expect(() => mod.createHydeRetriever({ vectorStore, provider, k: 0 })).toThrow(TypeError);
    expect(() => mod.createHydeRetriever({ vectorStore, provider, hypotheses: 3, maxCalls: 2 })).toThrow(TypeError);
    expect(() => mod.createHydeRetriever({ vectorStore, provider, template: "no placeholder" })).toThrow(/\{question\}/);
  });
});

describe("createStepBackRetriever", () => {
  it("merges original and step-back results in order, original first on ties", async () => {
    const retriever = table({ "q?": ["a", "b"], "General?": ["c", "a"] });
    const provider = scriptedModel({ turns: ["General?\nignored second line"] });
    const result = await mod.createStepBackRetriever({ retriever, provider }).retrieve("q?");
    expect(retriever.invoke.mock.calls).toEqual([["q?"], ["General?"]]);
    expect(result.generated).toEqual(["General?"]);
    // a is in both lists, so it leads; c (step-back rank 1) beats b (original rank 2).
    expect(ids(result.documents)).toEqual(["a", "c", "b"]);
  });

  it("puts the original question's document first on an exact score tie and honours k", async () => {
    const retriever = table({ "q?": ["a"], "General?": ["c"] });
    const provider = scriptedModel({ turns: ["General?", "General?"] });
    expect(ids(await mod.createStepBackRetriever({ retriever, provider }).invoke("q?"))).toEqual(["a", "c"]);
    expect(ids(await mod.createStepBackRetriever({ retriever, provider, k: 1 }).invoke("q?"))).toEqual(["a"]);
  });

  it("fuses by summed reciprocal ranks, not by interleaving", async () => {
    // Interleaving would give x, z, y; y is in both lists, so its two rank-2 scores beat one rank-1 score.
    const retriever = table({ "q?": ["x", "y"], "General?": ["z", "y"] });
    const docs = await mod.createStepBackRetriever({ retriever, provider: scriptedModel({ turns: ["General?"] }) }).invoke("q?");
    expect(ids(docs)).toEqual(["y", "x", "z"]);
  });

  it("counts a document repeated within one list once", async () => {
    const retriever = table({ "q?": ["e"], "General?": ["x", "d", "d"] });
    const docs = await mod.createStepBackRetriever({ retriever, provider: scriptedModel({ turns: ["General?"] }) }).invoke("q?");
    expect(ids(docs)).toEqual(["e", "x", "d"]);
  });

  it("retrieves once when the step-back question equals the original", async () => {
    const retriever = table({ "q?": ["a"] });
    await mod.createStepBackRetriever({ retriever, provider: scriptedModel({ turns: ["Q?"] }) }).invoke("q?");
    expect(retriever.invoke).toHaveBeenCalledTimes(1);
  });
});

describe("createRewriteRetriever", () => {
  it("retrieves with the rewritten query and returns it", async () => {
    const retriever = table({ "refund policy for Germany": ["de-refunds"] });
    const provider = scriptedModel({ turns: ["  refund policy for Germany  "] });
    const result = await mod.createRewriteRetriever({ retriever, provider, template: "Standalone: {question} / {question}" })
      .retrieve("and for Germany?");
    expect(retriever.invoke.mock.calls).toEqual([["refund policy for Germany"]]);
    expect(result).toEqual({ generated: ["refund policy for Germany"], documents: [{ id: "de-refunds", pageContent: "de-refunds", metadata: {} }], modelCalls: 1 });
    expect(provider.requests[0]!.messages[0]!.content).toBe("Standalone: and for Germany? / and for Germany?");
  });

  it("uses the provider id as the model unless one is given", async () => {
    const provider = scriptedModel({ id: "fixture", turns: ["x", "x"] });
    await mod.createRewriteRetriever({ retriever: table({}), provider }).invoke("q");
    await mod.createRewriteRetriever({ retriever: table({}), provider, model: "chosen" }).invoke("q");
    expect(provider.requests.map(request => request.agent.model)).toEqual(["fixture", "chosen"]);
  });
});

describe("failures and cancellation", () => {
  it("wraps a model failure in a typed error that carries no prompt or query text", async () => {
    const secret = "account 4242 and my home address";
    const provider = scriptedModel({ turns: [new Error(`provider echoed: ${secret}`)] });
    const retriever = table({});
    const error = await mod.createRewriteRetriever({ retriever, provider }).invoke(secret).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(mod.QueryTransformError);
    expect(error).toMatchObject({ name: "QueryTransformError", code: "model_failed", transform: "rewrite", calls: 1 });
    const err = error as Error;
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify({ ...err, message: err.message, stack: err.stack })).not.toContain("4242");
    expect(retriever.invoke).not.toHaveBeenCalled();
  });

  it("treats malformed provider content as model_failed", async () => {
    const provider = { id: "bad", supports: ["text" as const], generate: async () => ({ content: 42 as unknown as string }) };
    await expect(mod.createStepBackRetriever({ retriever: table({}), provider }).invoke("q")).rejects.toMatchObject({ code: "model_failed" });
  });

  it("does not wrap retriever failures", async () => {
    const failure = new Error("store down");
    const retriever: Retriever = { invoke: async () => { throw failure; } };
    await expect(mod.createRewriteRetriever({ retriever, provider: scriptedModel({ turns: ["x"] }) }).invoke("q")).rejects.toBe(failure);
  });

  it("stops before the next model call when aborted, rejecting with the signal's reason", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const provider = scriptedModel({ turns: [() => { controller.abort(reason); return ""; }, "never"] });
    const vectorStore = await store();
    const search = vi.spyOn(vectorStore, "similaritySearch");
    await expect(mod.createHydeRetriever({ vectorStore, provider, hypotheses: 2, signal: controller.signal }).invoke("q")).rejects.toBe(reason);
    expect(provider.calls).toBe(1);
    expect(search).not.toHaveBeenCalled();
  });

  it("makes no model call when aborted right after invoke returns", async () => {
    const controller = new AbortController();
    const provider = scriptedModel({ turns: ["x"] });
    const retriever = table({});
    const pending = mod.createRewriteRetriever({ retriever, provider, signal: controller.signal }).invoke("q");
    controller.abort(new Error("late"));
    await expect(pending).rejects.toThrow("late");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(provider.calls).toBe(0);
    expect(retriever.invoke).not.toHaveBeenCalled();
  });

  it("rejects at once when the signal is already aborted, making no model call", async () => {
    const controller = new AbortController();
    controller.abort(new Error("early"));
    const provider = scriptedModel({ turns: ["x"] });
    await expect(mod.createStepBackRetriever({ retriever: table({}), provider, signal: controller.signal }).invoke("q")).rejects.toThrow("early");
    expect(provider.calls).toBe(0);
  });

  it("reads options as own data properties only", () => {
    const provider = scriptedModel({ turns: ["x"] });
    const inherited = Object.assign(Object.create({ retriever: table({}) }) as object, { provider });
    expect(() => mod.createRewriteRetriever(inherited as never)).toThrow(TypeError);
    const accessor = { provider, get retriever() { return table({}); } };
    expect(() => mod.createRewriteRetriever(accessor)).toThrow(/accessor/);
  });
});

describe("dedupe keys for documents without an id", () => {
  const stepBack = (rows: Record<string, RetrieverDocument[]>) => mod.createStepBackRetriever({
    retriever: { invoke: async (query: string) => rows[query] ?? [] },
    provider: scriptedModel({ turns: ["General?"] })
  });
  const typed = "step-back retriever: invalid retrieval document metadata";

  it("rejects BigInt metadata with the module's typed error, not a raw serialisation error", async () => {
    const error = await stepBack({ "q?": [{ pageContent: "x", metadata: { n: 1n } }] }).invoke("q?").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(typed);
  });

  it("rejects circular metadata with the typed error", async () => {
    const metadata: Record<string, unknown> = {};
    metadata.self = metadata;
    await expect(stepBack({ "q?": [{ pageContent: "x", metadata }] }).invoke("q?")).rejects.toThrow(typed);
  });

  it("does not collapse documents whose non-JSON metadata would serialise alike", async () => {
    const result = stepBack({
      "q?": [{ pageContent: "x", metadata: { at: new Date(1) } }],
      "General?": [{ pageContent: "x", metadata: { at: new Date(2) } }]
    }).invoke("q?");
    await expect(result).rejects.toThrow(typed);
  });

  it("HyDE max merging rejects id-less BigInt metadata with the typed error", async () => {
    const vectorStore = {
      similaritySearch: async () => [],
      similaritySearchWithScore: async () => [[{ pageContent: "x", metadata: { n: 1n } }, 0.5]],
      addDocuments: async () => [], delete: async () => {}, maxMarginalRelevanceSearch: async () => []
    } as unknown as InMemoryVectorStore;
    await expect(mod.createHydeRetriever({ vectorStore, provider: scriptedModel({ turns: ["Passage."] }), merge: "max" }).invoke("q?"))
      .rejects.toThrow("hyde retriever: invalid retrieval document metadata");
  });

  it("keeps documents that have an id, whatever their metadata holds", async () => {
    const docs = await stepBack({
      "q?": [{ id: "a", pageContent: "x", metadata: { at: new Date(1) } }],
      "General?": [{ id: "b", pageContent: "x", metadata: { at: new Date(2) } }]
    }).invoke("q?");
    expect(ids(docs)).toEqual(["a", "b"]);
  });

  it("still merges equal id-less documents with plain JSON metadata", async () => {
    const docs = await stepBack({
      "q?": [{ pageContent: "x", metadata: { tags: ["a"], n: 1 } }],
      "General?": [{ pageContent: "x", metadata: { n: 1, tags: ["a"] } }]
    }).invoke("q?");
    expect(docs).toHaveLength(1);
  });
});

describe("hardening of max merging and echoed passages", () => {
  const stub = (search: (text: string) => unknown[]) => ({
    similaritySearch: async () => [],
    similaritySearchWithScore: vi.fn(async (text: string) => search(text)),
    addDocuments: async () => [], delete: async () => {}, maxMarginalRelevanceSearch: async () => []
  }) as unknown as InMemoryVectorStore;

  it("HyDE max merging rejects a NaN or infinite score with the typed error", async () => {
    for (const score of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const vectorStore = stub(() => [[{ id: "a", pageContent: "a", metadata: {} }, score]]);
      await expect(mod.createHydeRetriever({ vectorStore, provider: scriptedModel({ turns: ["Passage."] }), merge: "max" }).invoke("q?"))
        .rejects.toThrow("hyde retriever: invalid scored retrieval result");
    }
  });

  it("HyDE max merging rejects a score pair with a hole", async () => {
    const pair = [{ id: "a", pageContent: "a", metadata: {} }, , ] as unknown[];
    pair.length = 2;
    const vectorStore = stub(() => [pair]);
    await expect(mod.createHydeRetriever({ vectorStore, provider: scriptedModel({ turns: ["Passage."] }), merge: "max" }).invoke("q?"))
      .rejects.toThrow("hyde retriever: invalid scored retrieval result");
  });

  it("HyDE with includeQuery searches once when the model's passage echoes the question", async () => {
    const vectorStore = stub(() => [[{ id: "a", pageContent: "a", metadata: {} }, 0.5]]);
    await mod.createHydeRetriever({ vectorStore, provider: scriptedModel({ turns: [" Q? "] }), merge: "max", includeQuery: true, hypotheses: 1 }).invoke("q?");
    expect(vi.mocked(vectorStore.similaritySearchWithScore as never)).toHaveBeenCalledTimes(1);
  });
});
