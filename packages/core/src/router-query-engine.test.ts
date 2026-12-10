import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import type { RouterQueryEngineOptions } from "./router-query-engine.js";
import type { QueryEngineResponse } from "./query-engine.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage, ToolExecutionContext } from "./types.js";

const SENTINEL = "rq-sentinel-41c9";

type Entry = RouterQueryEngineOptions["engines"][number];
type Scripted = ModelProvider & { requests: ModelRequest[] };

/** A provider that answers each request with the next scripted reply; a reply may carry usage. */
function scriptedProvider(...replies: (string | { content: string; usage: ModelUsage })[]): Scripted {
  const requests: ModelRequest[] = [];
  return {
    id: "scripted-router",
    supports: ["text"],
    requests,
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      const reply = replies.shift() ?? "";
      return typeof reply === "string" ? { content: reply } : { content: reply.content, usage: reply.usage };
    }
  };
}

/** A provider whose first call answers `first` and whose later calls fail. */
function failingAfter(first: string): Scripted {
  const requests: ModelRequest[] = [];
  return {
    id: "failing-router",
    supports: ["text"],
    requests,
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      if (requests.length > 1) throw new Error(`provider failure ${SENTINEL}`);
      return { content: first };
    }
  };
}

function reply(...names: string[]): string {
  return JSON.stringify({ routes: names.map((name) => ({ name, reason: `${name} fits` })) });
}

function response(answer: string, extra: Partial<QueryEngineResponse> = {}): QueryEngineResponse {
  return { answer, sources: [], sourceIds: [], citedDocuments: [], unknownCitations: 0, calls: 1, usage: {}, ...extra };
}

type Fake = { calls: { question: string; signal: AbortSignal | undefined }[]; query: (question: string, call?: { signal?: AbortSignal }) => Promise<QueryEngineResponse> };

/** An engine that records its calls and returns `fixed`. */
function fakeEngine(fixed: QueryEngineResponse): Fake {
  const calls: Fake["calls"] = [];
  return {
    calls,
    async query(question, call) {
      calls.push({ question, signal: call?.signal });
      return fixed;
    }
  };
}

const GUIDES = response("Rotate the key in settings. [1]", {
  sources: [{ id: "g1", pageContent: "Keys rotate in settings.", metadata: {} }],
  sourceIds: ["g1"],
  citedDocuments: [1],
  calls: 1,
  usage: { inputTokens: 10, outputTokens: 5 }
});
const BILLING = response("Invoices are monthly. [2]", {
  sources: [
    { id: "b1", pageContent: "Plans renew yearly.", metadata: {} },
    { id: "b2", pageContent: "Invoices are monthly.", metadata: {} }
  ],
  sourceIds: ["b2"],
  citedDocuments: [2],
  calls: 1,
  usage: { inputTokens: 20, outputTokens: 7 }
});

function entries(guides: Fake = fakeEngine(GUIDES), billing: Fake = fakeEngine(BILLING), incidents: Fake = fakeEngine(response("No incidents."))): Entry[] {
  return [
    { name: "guides", description: "Setup guides and key rotation", engine: guides },
    { name: "billing", description: "Invoices, refunds and prices", engine: billing },
    { name: "incidents", description: "Outages and incident reports", engine: incidents }
  ];
}

/** Awaits a rejection and checks it is a router query engine error with `code`. */
async function rejection(promise: Promise<unknown>, code: string): Promise<Error> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error instanceof core.RouterQueryEngineError).toBe(true);
  expect((error as { code: string }).code).toBe(code);
  return error as Error;
}

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** Stand-in embedder: one count per topic axis (guides, billing, incidents). */
const TOPICS: Record<string, number> = { setup: 0, guides: 0, key: 0, rotation: 0, rotate: 0, invoices: 1, refunds: 1, prices: 1, charged: 1, outages: 2, incident: 2, incidents: 2, reports: 2 };
function topicEmbedder() {
  const embed = (text: string) => {
    const vector = [0, 0, 0];
    for (const word of text.toLowerCase().split(/[^a-z]+/)) {
      const axis = TOPICS[word];
      if (axis !== undefined) vector[axis]! += 1;
    }
    return vector;
  };
  return { dimensions: 3, async embedBatch(texts: string[]) { return texts.map(embed); } };
}

describe("router query engine", () => {
  it("single mode sends the question to the engine the model chooses and returns its answer with metadata.selected", async () => {
    const guides = fakeEngine(GUIDES);
    const billing = fakeEngine(BILLING);
    const provider = scriptedProvider(reply("billing"));
    const router = core.createRouterQueryEngine({ engines: entries(guides, billing), model: provider });
    const result = await router.query("When do invoices go out?");
    expect(billing.calls.length).toBe(1);
    expect(billing.calls[0]!.question).toBe("When do invoices go out?");
    expect(guides.calls.length).toBe(0);
    expect(result.answer).toBe(BILLING.answer);
    expect(result.sourceIds).toEqual(["b2"]);
    expect(result.citedDocuments).toEqual([2]);
    expect(result.sources).toEqual(BILLING.sources);
    expect(result.calls).toBe(1);
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 7 });
    expect(result.metadata).toEqual({ selected: [{ name: "billing", reason: "billing fits" }], fallback: false });
    expect(result).not.toBe(BILLING);
    expect(provider.requests.length).toBe(1);
  });

  it("the selector makes one model call that lists every engine name and description and holds the question", async () => {
    const provider = scriptedProvider(reply("guides"));
    const router = core.createRouterQueryEngine({ engines: entries(), model: provider });
    await router.query("How do I rotate a key?");
    expect(provider.requests.length).toBe(1);
    const text = provider.requests[0]!.messages.map((message) => String(message.content)).join("\n");
    for (const entry of entries()) expect(text).toContain(`${entry.name}: ${entry.description}`);
    expect(text).toContain("How do I rotate a key?");
  });

  it("multi mode queries each chosen engine once and combines the answers in one synthesis", async () => {
    const guides = fakeEngine(GUIDES);
    const billing = fakeEngine(BILLING);
    const incidents = fakeEngine(response("No incidents."));
    const provider = scriptedProvider(
      reply("guides", "billing"),
      { content: "Billing is monthly [2] and keys rotate in settings [1].", usage: { inputTokens: 30, outputTokens: 9 } }
    );
    const router = core.createRouterQueryEngine({ engines: entries(guides, billing, incidents), selector: "multi", model: provider });
    const result = await router.query("How do I rotate keys and when am I billed?");
    expect(guides.calls.length).toBe(1);
    expect(billing.calls.length).toBe(1);
    expect(incidents.calls.length).toBe(0);
    expect(provider.requests.length).toBe(2);
    const prompt = provider.requests[1]!.messages.map((message) => String(message.content)).join("\n");
    expect(prompt).toContain('Answer from source "guides": Rotate the key in settings.');
    expect(prompt).toContain('Answer from source "billing": Invoices are monthly.');
    expect(prompt).not.toContain("Rotate the key in settings. [1]");
    expect(prompt).not.toContain("Invoices are monthly. [2]");
    expect(result.answer).toBe("Billing is monthly [2] and keys rotate in settings [1].");
    expect(result.sources).toEqual([...GUIDES.sources, ...BILLING.sources]);
    // Cited in order: billing (2nd engine, offset 1), then guides.
    expect(result.sourceIds).toEqual(["b2", "g1"]);
    expect(result.citedDocuments).toEqual([3, 1]);
    expect(result.unknownCitations).toBe(0);
    expect(result.calls).toBe(3);
    expect(result.usage).toEqual({ inputTokens: 60, outputTokens: 21 });
    expect(result.metadata.selected.map((choice) => choice.name)).toEqual(["guides", "billing"]);
    expect(result.metadata.fallback).toBe(false);
  });

  it("multi mode with one chosen engine returns that answer with no synthesis call", async () => {
    const guides = fakeEngine(GUIDES);
    const provider = scriptedProvider(reply("guides"));
    const router = core.createRouterQueryEngine({ engines: entries(guides), selector: "multi", model: provider });
    const result = await router.query("How do I rotate a key?");
    expect(provider.requests.length).toBe(1);
    expect(guides.calls.length).toBe(1);
    expect(result.answer).toBe(GUIDES.answer);
    expect(result.sourceIds).toEqual(["g1"]);
    expect(result.citedDocuments).toEqual([1]);
    expect(result.calls).toBe(1);
    expect(result).not.toBe(GUIDES);
    expect(result.metadata.selected.map((choice) => choice.name)).toEqual(["guides"]);
  });

  it("unknown and repeated names in the reply are dropped and maxSelections caps the selection", async () => {
    const guides = fakeEngine(GUIDES);
    const billing = fakeEngine(BILLING);
    const incidents = fakeEngine(response("No incidents."));
    const provider = scriptedProvider(reply("ghost", "guides", "guides", "billing", "incidents"), "Both answers [1][2].");
    const router = core.createRouterQueryEngine({ engines: entries(guides, billing, incidents), selector: "multi", maxSelections: 2, model: provider });
    const result = await router.query("Tell me about keys and invoices");
    expect(result.metadata.selected.map((choice) => choice.name)).toEqual(["guides", "billing"]);
    expect(guides.calls.length).toBe(1);
    expect(billing.calls.length).toBe(1);
    expect(incidents.calls.length).toBe(0);
    expect(provider.requests.length).toBe(2);
  });

  it("a reply with no known engine rejects with no_route and a malformed reply with selector_failed; no engine runs and the message holds no reply or question text", async () => {
    const guides = fakeEngine(GUIDES);
    const question = `What about ${SENTINEL}?`;
    const unknown = core.createRouterQueryEngine({ engines: entries(guides), model: scriptedProvider(reply(SENTINEL, "ghost")) });
    const noRoute = await rejection(unknown.query(question), "no_route");
    const malformed = core.createRouterQueryEngine({ engines: entries(guides), model: scriptedProvider(`not json ${SENTINEL}`) });
    const failed = await rejection(malformed.query(question), "selector_failed");
    expect(guides.calls.length).toBe(0);
    for (const error of [noRoute, failed]) {
      expect(error.message).not.toContain(SENTINEL);
      expect(error.message).not.toContain("guides");
      expect(error.message).not.toContain("Setup guides");
      expect("cause" in error).toBe(false);
    }
  });

  it("fallback answers from the named engine when selection fails and sets metadata.fallback", async () => {
    const guides = fakeEngine(GUIDES);
    const billing = fakeEngine(BILLING);
    for (const bad of ["not json", reply("ghost"), JSON.stringify({ routes: [] })]) {
      const router = core.createRouterQueryEngine({ engines: entries(guides, billing), model: scriptedProvider(bad), fallback: "guides" });
      const result = await router.query("Anything at all?");
      expect(result.answer).toBe(GUIDES.answer);
      expect(result.metadata).toEqual({ selected: [{ name: "guides" }], fallback: true });
    }
    expect(guides.calls.length).toBe(3);
    expect(billing.calls.length).toBe(0);
    const failing: ModelProvider = { id: "down", supports: ["text"], async generate() { throw new Error("down"); } };
    const down = core.createRouterQueryEngine({ engines: entries(guides, billing), model: failing, fallback: "billing" });
    expect((await down.query("Anything at all?")).metadata.fallback).toBe(true);
    expect(billing.calls.length).toBe(1);
  });

  it("a selector object is used as given: embeddingSelector routes with no model", async () => {
    const guides = fakeEngine(GUIDES);
    const billing = fakeEngine(BILLING);
    const router = core.createRouterQueryEngine({ engines: entries(guides, billing), selector: core.embeddingSelector({ embedder: topicEmbedder() }) });
    const result = await router.query("Which invoices and refunds apply?");
    expect(billing.calls.length).toBe(1);
    expect(guides.calls.length).toBe(0);
    expect(result.answer).toBe(BILLING.answer);
    expect(result.metadata.selected.length).toBe(1);
    expect(result.metadata.selected[0]!.name).toBe("billing");
    expect(typeof result.metadata.selected[0]!.score).toBe("number");
    expect(result.metadata.fallback).toBe(false);
  });

  it("invalid options throw invalid_option without the bad value", () => {
    const model = scriptedProvider();
    const base = (): RouterQueryEngineOptions => ({ engines: entries(), model });
    const many: Entry[] = Array.from({ length: 33 }, (_, index) => ({ name: `e${index}`, description: "An engine", engine: fakeEngine(GUIDES) }));
    const cases: [string, RouterQueryEngineOptions][] = [
      ["no engines", { ...base(), engines: [] }],
      ["33 engines", { ...base(), engines: many }],
      ["duplicate name", { ...base(), engines: [{ name: SENTINEL, description: "One", engine: fakeEngine(GUIDES) }, { name: SENTINEL, description: "Two", engine: fakeEngine(GUIDES) }] }],
      ["blank description", { ...base(), engines: [{ name: "guides", description: "  ", engine: fakeEngine(GUIDES) }] }],
      ["no query", { ...base(), engines: [{ name: "guides", description: "Guides", engine: {} as never }] }],
      ["maxSelections 0", { ...base(), selector: "multi", maxSelections: 0 }],
      ["maxSelections 1.5", { ...base(), selector: "multi", maxSelections: 1.5 }],
      ["maxSelections above length", { ...base(), selector: "multi", maxSelections: 4 }],
      ["single with 2", { ...base(), selector: "single", maxSelections: 2 }],
      ["summarizer with one selection", { ...base(), summarizer: { mode: "compact" } }],
      ["bad summarizer mode", { ...base(), selector: "multi", summarizer: { mode: SENTINEL as never } }],
      ["string selector without model", { engines: entries() }],
      ["model without generate", { engines: entries(), model: { id: "x", supports: ["text"] } as never }],
      ["unknown fallback", { ...base(), fallback: SENTINEL }]
    ];
    for (const [label, options] of cases) {
      const error = thrown(() => core.createRouterQueryEngine(options));
      expect(error instanceof core.RouterQueryEngineError, label).toBe(true);
      expect((error as { code: string }).code, label).toBe("invalid_option");
      expect((error as Error).message, label).not.toContain(SENTINEL);
    }
  });

  it("an aborted signal rejects with aborted before any model call; an abort during an engine query rejects with aborted", async () => {
    const provider = scriptedProvider(reply("guides"));
    const guides = fakeEngine(GUIDES);
    const early = new AbortController();
    early.abort();
    const router = core.createRouterQueryEngine({ engines: entries(guides), model: provider });
    await rejection(router.query("How do I rotate a key?", { signal: early.signal }), "aborted");
    const lifetime = core.createRouterQueryEngine({ engines: entries(guides), model: provider, signal: early.signal });
    await rejection(lifetime.query("How do I rotate a key?"), "aborted");
    expect(provider.requests.length).toBe(0);
    expect(guides.calls.length).toBe(0);

    // An engine that ignores its signal and never settles.
    const hung: Fake = { calls: [], query: () => new Promise<QueryEngineResponse>(() => undefined) };
    const during = core.createRouterQueryEngine({ engines: entries(hung), model: scriptedProvider(reply("guides")) });
    const controller = new AbortController();
    const pending = during.query("How do I rotate a key?", { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await rejection(pending, "aborted");

    // The question is checked before any model call.
    for (const bad of ["", "   ", "x".repeat(100_001), 5 as never]) await rejection(router.query(bad), "invalid_question");
    expect(provider.requests.length).toBe(0);
  });

  it("an engine failure in multi mode aborts the other engine queries and rejects with that failure", async () => {
    const boom = new Error("engine exploded");
    let seen: AbortSignal | undefined;
    const failing: Fake = { calls: [], query: async () => { throw boom; } };
    const waiting: Fake = {
      calls: [],
      query: (_question, call) => new Promise<QueryEngineResponse>((_resolve, reject) => {
        seen = call?.signal;
        call?.signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      })
    };
    const provider = scriptedProvider(reply("guides", "billing"));
    const router = core.createRouterQueryEngine({ engines: entries(failing, waiting), selector: "multi", model: provider });
    await expect(router.query("How do I rotate keys and pay invoices?")).rejects.toBe(boom);
    expect(seen?.aborted).toBe(true);
    expect(provider.requests.length).toBe(1);
  });

  it("a malformed engine response rejects with invalid_response", async () => {
    const bad: unknown[] = [
      { ...GUIDES, answer: 5 },
      { ...GUIDES, sources: "none" },
      { ...GUIDES, sourceIds: [1] },
      { ...GUIDES, citedDocuments: ["1"] },
      { ...GUIDES, unknownCitations: Number.NaN },
      { ...GUIDES, calls: "1" },
      { ...GUIDES, usage: null },
      null
    ];
    for (const value of bad) {
      const engine: Fake = { calls: [], query: async () => value as QueryEngineResponse };
      const router = core.createRouterQueryEngine({ engines: entries(engine), model: scriptedProvider(reply("guides")) });
      await rejection(router.query("How do I rotate a key?"), "invalid_response");
    }
    const multi = core.createRouterQueryEngine({
      engines: entries(fakeEngine(GUIDES), { calls: [], query: async () => ({ answer: 1 }) as never }),
      selector: "multi",
      model: scriptedProvider(reply("guides", "billing"))
    });
    await rejection(multi.query("Keys and invoices?"), "invalid_response");
  });

  it("an engine response whose citedDocuments are not whole positions within its sources rejects with invalid_response", async () => {
    const bad: QueryEngineResponse[] = [
      { ...GUIDES, citedDocuments: [0] },
      { ...GUIDES, citedDocuments: [2] },
      { ...GUIDES, citedDocuments: [-1] },
      { ...GUIDES, citedDocuments: [0.5] },
      { ...GUIDES, unknownCitations: -1 },
      { ...GUIDES, unknownCitations: 0.5 }
    ];
    for (const value of bad) {
      const engine: Fake = { calls: [], query: async () => value };
      const router = core.createRouterQueryEngine({ engines: entries(engine), model: scriptedProvider(reply("guides")) });
      await rejection(router.query("How do I rotate a key?"), "invalid_response");
    }
    // In multi mode an out-of-range position would be shifted onto another engine's source.
    const multi = core.createRouterQueryEngine({
      engines: entries(fakeEngine({ ...GUIDES, citedDocuments: [0] }), fakeEngine(BILLING)),
      selector: "multi",
      model: scriptedProvider(reply("guides", "billing"), "Keys rotate in settings [1].")
    });
    await rejection(multi.query("Keys and invoices?"), "invalid_response");
  });

  it("a summarizer tokenizer without own encode and decode functions throws invalid_option at construction", () => {
    const model = scriptedProvider();
    const bad: unknown[] = [{}, { encode: (text: string) => [text] }, { decode: (tokens: string[]) => tokens.join("") }];
    for (const tokenizer of bad) {
      const error = thrown(() => core.createRouterQueryEngine({ engines: entries(), selector: "multi", model, summarizer: { tokenizer: tokenizer as never } }));
      expect(error instanceof core.RouterQueryEngineError).toBe(true);
      expect((error as { code: string }).code).toBe("invalid_option");
    }
    const ok = { encode: (text: string) => [text], decode: (tokens: string[]) => tokens.join("") };
    expect(thrown(() => core.createRouterQueryEngine({ engines: entries(), selector: "multi", model, summarizer: { tokenizer: ok as never } }))).toBe(undefined);
  });

  it("a summarizer failure rejects with summarize_failed", async () => {
    const provider = failingAfter(reply("guides", "billing"));
    const router = core.createRouterQueryEngine({ engines: entries(), selector: "multi", model: provider });
    const error = await rejection(router.query("Keys and invoices?"), "summarize_failed");
    expect(error.message).not.toContain(SENTINEL);
    expect("cause" in error).toBe(false);
    expect(provider.requests.length).toBe(2);
  });

  it("a router query engine nests as an engine of another router and works with queryEngineTool", async () => {
    const guides = fakeEngine(GUIDES);
    const inner = core.createRouterQueryEngine({ engines: entries(guides), model: scriptedProvider(reply("guides")) });
    const outerProvider = scriptedProvider(reply("docs"));
    const outer = core.createRouterQueryEngine({
      engines: [
        { name: "docs", description: "Product documentation", engine: inner },
        { name: "status", description: "Service status", engine: fakeEngine(response("All good.")) }
      ],
      model: outerProvider
    });
    const result = await outer.query("How do I rotate a key?");
    expect(result.answer).toBe(GUIDES.answer);
    expect(result.metadata.selected).toEqual([{ name: "docs", reason: "docs fits" }]);
    expect(guides.calls.length).toBe(1);

    const tool = core.queryEngineTool(inner, { name: "ask_docs" });
    const again = scriptedProvider(reply("guides"), reply("guides"));
    const nested = core.createRouterQueryEngine({ engines: entries(guides), model: again });
    const answered = await core.queryEngineTool(nested).execute({ question: "How do I rotate a key?" }, {} as ToolExecutionContext);
    expect(answered).toEqual({ answer: GUIDES.answer, sourceIds: ["g1"] });
    expect(tool.name).toBe("ask_docs");
    const decision = await nested.route("How do I rotate a key?");
    expect(decision.fallback).toBe(false);
    expect(decision.routes.length).toBe(1);
  });
});
