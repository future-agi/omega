import { describe, expect, it, vi } from "vitest";
import { InMemoryVectorStore, asRetriever } from "./vector-store.js";
import type { Retriever, RetrieverDocument } from "./bm25-retriever.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type { QueryRoute, RouteSelector } from "./query-router.js";

// Dynamic import keeps the tests-only RED commit at named failures, not collection failure.
const modulePath = "./query-router.js";
const load = () => import(modulePath) as Promise<typeof import("./query-router.js")>;

// A deterministic embedder: each known word adds its concept axis; unknown words add nothing.
const AXES: Record<string, number> = {
  invoice: 0, billing: 0, refund: 0, charge: 0,
  crash: 1, error: 1, bug: 1, stack: 1,
  install: 2, setup: 2, configure: 2, guide: 2
};
function conceptEmbedder() {
  const calls: { texts: string[]; kind: unknown }[] = [];
  const embed = (text: string) => {
    const vector = [0, 0, 0];
    for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
      const axis = AXES[word];
      if (axis !== undefined) vector[axis]! += 1;
    }
    return vector;
  };
  const embedBatch = vi.fn(async (texts: readonly string[], kind?: unknown) => {
    calls.push({ texts: [...texts], kind });
    return texts.map(embed);
  });
  return { dimensions: 3, embedBatch, calls };
}

const CORPORA: Record<string, RetrieverDocument[]> = {
  billing: [
    { id: "b1", pageContent: "refund an invoice charge", metadata: { source: "billing-kb" } },
    { id: "shared", pageContent: "invoice crash error", metadata: {} }
  ],
  tickets: [
    { id: "t1", pageContent: "crash error stack bug", metadata: {} },
    { id: "shared", pageContent: "invoice crash error", metadata: {} }
  ],
  docs: [
    { id: "d1", pageContent: "install setup guide", metadata: {} }
  ]
};

async function storeRetriever(docs: RetrieverDocument[]): Promise<Retriever> {
  const store = new InMemoryVectorStore({ embedder: conceptEmbedder() });
  await store.addDocuments(docs);
  return asRetriever(store, { k: 4 });
}

async function routes(): Promise<QueryRoute[]> {
  return [
    { name: "billing", description: "invoice billing refund charge questions", retriever: await storeRetriever(CORPORA.billing!) },
    { name: "tickets", description: "crash error bug reports with stack traces", retriever: await storeRetriever(CORPORA.tickets!) },
    { name: "docs", description: "install setup configure guide", retriever: await storeRetriever(CORPORA.docs!) }
  ];
}

function scriptedProvider(...replies: (string | Error)[]) {
  const requests: ModelRequest[] = [];
  const generate = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
    requests.push(request);
    const reply = replies.shift();
    if (reply === undefined) throw new Error("no scripted reply left");
    if (reply instanceof Error) throw reply;
    return { content: reply };
  });
  const provider: ModelProvider = { id: "scripted-model", supports: ["text"], generate };
  return { provider, generate, requests };
}

const ids = (docs: RetrieverDocument[]) => docs.map((doc) => doc.id);
const SECRET_QUERY = "my account number is 4111-1111 and the invoice crashed";

describe("createRouterRetriever with llmSelector", () => {
  it("routes a single query to the named route and tags each document with it", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const { provider, generate, requests } = scriptedProvider(JSON.stringify({ routes: [{ name: "docs", reason: "setup question" }] }));
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider }) });
    const docs = await router.invoke("how do I install it?");
    expect(ids(docs)).toEqual(["d1"]);
    expect(docs[0]!.metadata).toEqual({ route: "docs" });
    expect(generate).toHaveBeenCalledTimes(1);
    const prompt = JSON.stringify(requests[0]!.messages);
    for (const name of ["billing", "tickets", "docs"]) expect(prompt).toContain(name);
    expect(requests[0]!.agent.model).toBe("scripted-model");
    expect(requests[0]!.tools).toEqual([]);
  });

  it("route() returns the decision with reasons and makes exactly one model call", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const { provider, generate } = scriptedProvider(JSON.stringify({ routes: [{ name: "tickets", reason: "a crash report" }] }));
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider, model: "router-model" }) });
    expect(await router.route("the app crashed")).toEqual({ routes: [{ name: "tickets", reason: "a crash report" }], fallback: false });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0].agent.model).toBe("router-model");
  });

  it("single mode uses only the first known name even when the model returns several", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const { provider } = scriptedProvider(JSON.stringify({ routes: ["billing", "tickets"] }));
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider }) });
    expect(await router.route("invoice")).toEqual({ routes: [{ name: "billing" }], fallback: false });
  });

  it("multi mode queries up to maxRoutes routes, merges them with RRF and deduplicates by id", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const { provider } = scriptedProvider(JSON.stringify({ routes: ["tickets", "billing", "docs"] }));
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider }), multi: { maxRoutes: 2 } });
    const docs = await router.invoke("invoice crash error");
    // "shared" is ranked first by both routes, so RRF puts it first; it appears once.
    expect(ids(docs)).toEqual(["shared", "t1", "b1"]);
    expect(docs.map((doc) => doc.metadata.route)).toEqual(["tickets", "tickets", "billing"]);
    expect(docs[2]!.metadata).toEqual({ source: "billing-kb", route: "billing" });
  });

  it("an unknown route name goes to the fallback route", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const { provider } = scriptedProvider(JSON.stringify({ routes: ["weather"] }));
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider }), fallback: "docs" });
    const docs = await router.invoke("anything");
    expect(ids(docs)).toEqual(["d1"]);
    expect(docs[0]!.metadata.route).toBe("docs");
  });

  it("route() reports the fallback when the model names no known route", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const { provider } = scriptedProvider(JSON.stringify({ routes: ["weather"] }));
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider }), fallback: "docs" });
    expect(await router.route("anything")).toEqual({ routes: [{ name: "docs" }], fallback: true });
  });

  it("an unknown route name without a fallback rejects with a typed, payload-free error", async () => {
    const { createRouterRetriever, llmSelector, QueryRouterError } = await load();
    const { provider } = scriptedProvider(JSON.stringify({ routes: ["weather-4111"] }));
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider }) });
    const error = await router.invoke(SECRET_QUERY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("no_route");
    expect(String((error as Error).message)).not.toContain("4111");
    expect(String((error as Error).message)).not.toContain("weather");
    expect(JSON.stringify(error)).not.toContain("4111");
  });

  it.each([
    ["not JSON", "billing please"],
    ["extra keys", JSON.stringify({ routes: ["billing"], note: "x" })],
    ["routes not an array", JSON.stringify({ routes: "billing" })],
    ["a non-string name", JSON.stringify({ routes: [{ name: 7 }] })]
  ])("malformed model output (%s) goes to the fallback, or rejects without a fallback", async (_label, reply) => {
    const { createRouterRetriever, llmSelector, QueryRouterError } = await load();
    const withFallback = createRouterRetriever({
      routes: await routes(), selector: llmSelector({ provider: scriptedProvider(reply).provider }), fallback: "billing"
    });
    expect(await withFallback.route("q")).toEqual({ routes: [{ name: "billing" }], fallback: true });
    const without = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider: scriptedProvider(reply).provider }) });
    const error = await without.route("q").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("selector_failed");
  });

  it.each([
    ["empty routes", JSON.stringify({ routes: [] })],
    ["unknown names only", JSON.stringify({ routes: ["weather", { name: "news" }] })]
  ])("a well-formed reply that chooses no known route (%s) rejects with no_route", async (_label, reply) => {
    const { createRouterRetriever, llmSelector, QueryRouterError } = await load();
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider: scriptedProvider(reply).provider }) });
    const error = await router.route("q").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("no_route");
  });

  it("a fenced reply of 100000 newlines is refused quickly with a typed error", async () => {
    const { createRouterRetriever, llmSelector, QueryRouterError } = await load();
    const reply = "```json\n" + "\n".repeat(100_000) + "x";
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider: scriptedProvider(reply).provider }) });
    const started = performance.now();
    const error = await router.route("q").catch((caught: unknown) => caught);
    expect(performance.now() - started).toBeLessThan(250);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("selector_failed");
    // Under the length cap too: the fence itself is stripped in linear time.
    const underCap = "```json\n" + "\n".repeat(60_000) + "x";
    const quick = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider: scriptedProvider(underCap).provider }) });
    const begun = performance.now();
    const refused = await quick.route("q").catch((caught: unknown) => caught);
    expect(performance.now() - begun).toBeLessThan(250);
    expect((refused as InstanceType<typeof QueryRouterError>).code).toBe("selector_failed");
  });

  it.each([
    ["a json fence", "```json\n{\"routes\":[\"tickets\"]}\n```"],
    ["a bare fence with spaces after the tag", "```json  \n{\"routes\":[\"tickets\"]}```"],
    ["a plain fence", "```\n{\"routes\":[\"tickets\"]}\n```"]
  ])("accepts %s around the JSON reply", async (_label, reply) => {
    const { createRouterRetriever, llmSelector } = await load();
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider: scriptedProvider(reply).provider }) });
    expect(await router.route("q")).toEqual({ routes: [{ name: "tickets" }], fallback: false });
  });

  it("a provider failure goes to the fallback, or rejects with selector_failed without the provider's text", async () => {
    const { createRouterRetriever, llmSelector, QueryRouterError } = await load();
    const failing = () => scriptedProvider(new Error(`upstream echoed ${SECRET_QUERY}`)).provider;
    const withFallback = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider: failing() }), fallback: "docs" });
    expect(await withFallback.route(SECRET_QUERY)).toEqual({ routes: [{ name: "docs" }], fallback: true });
    const without = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider: failing() }) });
    const error = await without.route(SECRET_QUERY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("selector_failed");
    expect((error as Error).message).not.toContain("4111");
    expect(Object.hasOwn(error as object, "cause")).toBe(false);
  });

  it("accepts a fenced JSON reply and uses a custom template for the instructions", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const { provider, requests } = scriptedProvider("```json\n{\"routes\":[\"billing\"]}\n```");
    const template = vi.fn(({ routes: listed, maxRoutes }: { routes: readonly { name: string }[]; maxRoutes: number }) =>
      `Pick ${maxRoutes} of ${listed.map((route) => route.name).join("|")} as {"routes":[...]}`);
    const router = createRouterRetriever({ routes: await routes(), selector: llmSelector({ provider, template }) });
    expect(await router.route("refund")).toEqual({ routes: [{ name: "billing" }], fallback: false });
    expect(template).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(requests[0]!.messages)).toContain("Pick 1 of billing|tickets|docs");
  });
});

describe("createRouterRetriever with embeddingSelector", () => {
  it("an embedder failure goes to the fallback or rejects with selector_failed, and the next call retries the descriptions", async () => {
    const { createRouterRetriever, embeddingSelector, QueryRouterError } = await load();
    const embedder = conceptEmbedder();
    embedder.embedBatch.mockRejectedValueOnce(new Error(`vendor said ${SECRET_QUERY}`));
    const selector = embeddingSelector({ embedder });
    const all = await routes();
    const withFallback = createRouterRetriever({ routes: all, selector, fallback: "docs" });
    expect(await withFallback.route(SECRET_QUERY)).toEqual({ routes: [{ name: "docs" }], fallback: true });
    expect(await withFallback.route("refund")).toEqual({ routes: [{ name: "billing", score: 1 }], fallback: false });
    // The failed description batch was not cached: the second call embedded the descriptions again.
    expect(embedder.embedBatch.mock.calls.filter(([texts]) => texts.length === 3)).toHaveLength(2);
    embedder.embedBatch.mockRejectedValueOnce(new Error("down"));
    const without = createRouterRetriever({ routes: all, selector: embeddingSelector({ embedder }) });
    const error = await without.route("refund").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("selector_failed");
  });

  it("does not keep description vectors a fail-soft embedder marked degraded, and routes correctly after it recovers", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const real = conceptEmbedder();
    let down = true;
    // During the outage the embedder answers with fallback vectors on the wrong axes (axis i -> 2 - i), as a lexical
    // fallback would, and says so through embedMany. embedBatch carries the same vectors with no flag.
    const answer = async (texts: readonly string[], kind?: unknown) => {
      const vectors = await real.embedBatch(texts, kind);
      return down ? vectors.map((vector) => [...vector].reverse()) : vectors;
    };
    const embedBatch = vi.fn(answer);
    const embedMany = vi.fn(async (texts: readonly string[], kind?: unknown) =>
      (await answer(texts, kind)).map((vector) => (down ? { vector, degraded: true } : { vector })));
    const router = createRouterRetriever({
      routes: await routes(), selector: embeddingSelector({ embedder: { dimensions: 3, embedBatch, embedMany } }), fallback: "docs"
    });
    await router.route("refund");
    down = false;
    expect(await router.route("refund")).toEqual({ routes: [{ name: "billing", score: 1 }], fallback: false });
    expect(await router.route("the setup guide")).toEqual({ routes: [{ name: "docs", score: 1 }], fallback: false });
    // Healthy description vectors are kept: a third query embeds only the query.
    const before = embedMany.mock.calls.length + embedBatch.mock.calls.length;
    await router.route("crash");
    expect(embedMany.mock.calls.length + embedBatch.mock.calls.length - before).toBe(1);
  });

  it("does not score a degraded query vector against cached real description vectors: the fallback is used, or the call rejects with selector_failed", async () => {
    const { createRouterRetriever, embeddingSelector, QueryRouterError } = await load();
    const real = conceptEmbedder();
    let outage = false;
    // The provider goes down after the descriptions are cached: only the query call degrades. It answers with a vector on
    // the wrong axes (axis i -> 2 - i), as a lexical fallback would, and flags it through embedMany; embedBatch carries
    // the same vector with no flag.
    const answer = async (texts: readonly string[], kind?: unknown) => {
      const vectors = await real.embedBatch(texts, kind);
      return outage && kind === "query" ? vectors.map((vector) => [...vector].reverse()) : vectors;
    };
    const embedBatch = vi.fn(answer);
    const embedMany = vi.fn(async (texts: readonly string[], kind?: unknown) =>
      (await answer(texts, kind)).map((vector) => (outage && kind === "query" ? { vector, degraded: true } : { vector })));
    const embedder = { dimensions: 3, embedBatch, embedMany };
    const all = await routes();
    const withFallback = createRouterRetriever({ routes: all, selector: embeddingSelector({ embedder }), fallback: "docs" });
    expect(await withFallback.route("refund")).toEqual({ routes: [{ name: "billing", score: 1 }], fallback: false });
    outage = true;
    // The reversed vector of "refund" sits on the weather/docs axis: scored against the real vectors it routes there.
    expect(await withFallback.route("refund")).toEqual({ routes: [{ name: "docs" }], fallback: true });
    const without = createRouterRetriever({ routes: all, selector: embeddingSelector({ embedder }) });
    const error = await without.route("refund").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("selector_failed");
    // The query went through embedMany, which carries the flag.
    expect(embedMany.mock.calls.some(([, kind]) => kind === "query")).toBe(true);
    // Once the provider recovers the same selector routes correctly again, on the cached description vectors.
    outage = false;
    expect(await withFallback.route("refund")).toEqual({ routes: [{ name: "billing", score: 1 }], fallback: false });
  });

  it("a query embedded through embedBatch alone (no embedMany) is unchanged", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const embedder = conceptEmbedder();
    const router = createRouterRetriever({ routes: await routes(), selector: embeddingSelector({ embedder }) });
    expect(await router.route("refund")).toEqual({ routes: [{ name: "billing", score: 1 }], fallback: false });
  });

  it("aborting during a hanging description embedding rejects with the abort reason", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const embedBatch = vi.fn((_texts: readonly string[]) => new Promise<number[][]>(() => undefined));
    const controller = new AbortController();
    const router = createRouterRetriever({
      routes: await routes(), selector: embeddingSelector({ embedder: { dimensions: 3, embedBatch } }), fallback: "docs"
    });
    const reason = new Error("cancelled");
    const pending = router.route("refund", { signal: controller.signal });
    await vi.waitFor(() => expect(embedBatch).toHaveBeenCalled());
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it("picks the route whose description is closest to the query", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const embedder = conceptEmbedder();
    const router = createRouterRetriever({ routes: await routes(), selector: embeddingSelector({ embedder }) });
    const decision = await router.route("the setup guide");
    expect(decision.fallback).toBe(false);
    expect(decision.routes.map((route) => route.name)).toEqual(["docs"]);
    expect(decision.routes[0]!.score).toBeCloseTo(1, 10);
    expect(ids(await router.invoke("the app crash"))).toEqual(["t1", "shared"]);
  });

  it("embeds route descriptions once and caches them across calls", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const embedder = conceptEmbedder();
    const router = createRouterRetriever({ routes: await routes(), selector: embeddingSelector({ embedder }) });
    await router.route("refund");
    await router.route("crash");
    await router.route("install");
    // One batch for the three descriptions, then one call per query.
    expect(embedder.embedBatch).toHaveBeenCalledTimes(4);
    expect(embedder.calls[0]!.texts).toHaveLength(3);
    expect(embedder.calls.slice(1).map((call) => call.texts)).toEqual([["refund"], ["crash"], ["install"]]);
  });

  it("concurrent first calls still embed the descriptions once", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const embedder = conceptEmbedder();
    const router = createRouterRetriever({ routes: await routes(), selector: embeddingSelector({ embedder }) });
    await Promise.all([router.route("refund"), router.route("crash")]);
    expect(embedder.calls.filter((call) => call.texts.length === 3)).toHaveLength(1);
    expect(embedder.embedBatch).toHaveBeenCalledTimes(3);
  });

  it("respects minScore: no description close enough goes to the fallback or rejects", async () => {
    const { createRouterRetriever, embeddingSelector, QueryRouterError } = await load();
    const all = await routes();
    const withFallback = createRouterRetriever({ routes: all, selector: embeddingSelector({ embedder: conceptEmbedder(), minScore: 0.9 }), fallback: "docs" });
    // "refund crash" is equally close to billing and tickets (about 0.71), below 0.9.
    expect(await withFallback.route("refund crash")).toEqual({ routes: [{ name: "docs" }], fallback: true });
    const without = createRouterRetriever({ routes: all, selector: embeddingSelector({ embedder: conceptEmbedder(), minScore: 0.9 }) });
    const error = await without.route("refund crash").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueryRouterError);
    expect((error as InstanceType<typeof QueryRouterError>).code).toBe("no_route");
  });

  it("breaks score ties by route order and ranks by score in multi mode", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const router = createRouterRetriever({ routes: await routes(), selector: embeddingSelector({ embedder: conceptEmbedder() }), multi: { maxRoutes: 3 } });
    const decision = await router.route("refund crash");
    expect(decision.routes.map((route) => route.name)).toEqual(["billing", "tickets", "docs"]);
    expect(decision.routes[0]!.score).toBeCloseTo(decision.routes[1]!.score!, 12);
    expect(decision.routes[2]!.score).toBe(0);
  });

  it("an unknown-word query scores zero everywhere and is still routed by order unless minScore excludes it", async () => {
    const { createRouterRetriever, embeddingSelector } = await load();
    const router = createRouterRetriever({ routes: await routes(), selector: embeddingSelector({ embedder: conceptEmbedder() }) });
    expect(await router.route("zzz")).toEqual({ routes: [{ name: "billing", score: 0 }], fallback: false });
  });
});

describe("createRouterRetriever bounds, validation and abort", () => {
  it("accepts a 64-character route name and rejects a 65-character one", async () => {
    const { createRouterRetriever, QUERY_ROUTER_MAX_NAME_LENGTH } = await load();
    expect(QUERY_ROUTER_MAX_NAME_LENGTH).toBe(64);
    const retriever: Retriever = { invoke: async () => [] };
    const selector: RouteSelector = { select: async () => [] };
    expect(() => createRouterRetriever({ routes: [{ name: "n".repeat(64), description: "d", retriever }], selector })).not.toThrow();
    expect(() => createRouterRetriever({ routes: [{ name: "n".repeat(65), description: "d", retriever }], selector })).toThrow(TypeError);
  });

  it("cuts a long reason to 500 code units without splitting a surrogate pair", async () => {
    const { createRouterRetriever, QUERY_ROUTER_MAX_REASON_LENGTH } = await load();
    expect(QUERY_ROUTER_MAX_REASON_LENGTH).toBe(500);
    const retriever: Retriever = { invoke: async () => [] };
    const reasons = ["r".repeat(600), `${"r".repeat(499)}\u{1F600}tail`];
    const router = createRouterRetriever({
      routes: [{ name: "a", description: "d", retriever }, { name: "b", description: "d", retriever }],
      selector: { select: async () => [{ name: "a", reason: reasons[0]! }, { name: "b", reason: reasons[1]! }] },
      multi: { maxRoutes: 2 }
    });
    const [first, second] = (await router.route("q")).routes;
    expect(first!.reason).toBe("r".repeat(500));
    expect(second!.reason).toBe("r".repeat(499));
  });

  it("route() rejects, rather than throws, on a bad per-call signal", async () => {
    const { createRouterRetriever } = await load();
    const router = createRouterRetriever({ routes: await routes(), selector: { select: async () => [{ name: "docs" }] } });
    let pending: Promise<unknown> | undefined;
    expect(() => { pending = router.route("q", { signal: "bad" as unknown as AbortSignal }); }).not.toThrow();
    await expect(pending).rejects.toThrow(TypeError);
    await expect(router.invoke("q", { signal: "bad" as unknown as AbortSignal })).rejects.toThrow(TypeError);
  });

  it("reads document metadata without running a Proxy get trap", async () => {
    const { createRouterRetriever } = await load();
    const get = vi.fn(() => "trap");
    const metadata = new Proxy({ k: "stored" }, { get });
    const router = createRouterRetriever({
      routes: [{ name: "a", description: "d", retriever: { invoke: async () => [{ pageContent: "x", metadata }] } }],
      selector: { select: async () => [{ name: "a" }] }
    });
    // A Proxy cannot be structured-cloned, so the call rejects; the trap never runs on the way.
    await expect(router.invoke("q")).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it("names its decision type QueryRouteDecision, so the root RouteDecision from route-control is not shadowed", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./query-router.ts", import.meta.url), "utf8");
    expect(source).toMatch(/^export interface QueryRouteDecision \{/m);
    expect(source).not.toMatch(/^export (interface|type) RouteDecision\b/m);
  });

  it("writes metadata.route as an own data field even when Object.prototype has a route setter", async () => {
    const { createRouterRetriever } = await load();
    const set = vi.fn();
    Object.defineProperty(Object.prototype, "route", { set, configurable: true });
    try {
      const router = createRouterRetriever({
        routes: [{ name: "a", description: "d", retriever: { invoke: async () => [{ pageContent: "x", metadata: {} }] } }],
        selector: { select: async () => [{ name: "a" }] }
      });
      const [doc] = await router.invoke("q");
      expect(Object.getOwnPropertyDescriptor(doc!.metadata, "route")).toMatchObject({ value: "a", writable: true, enumerable: true });
      expect(set).not.toHaveBeenCalled();
    } finally {
      delete (Object.prototype as Record<string, unknown>).route;
    }
  });

  it("rejects zero or more than 32 routes, duplicate names, unknown fallbacks and bad maxRoutes", async () => {
    const { createRouterRetriever, QUERY_ROUTER_MAX_ROUTES } = await load();
    expect(QUERY_ROUTER_MAX_ROUTES).toBe(32);
    const retriever: Retriever = { invoke: async () => [] };
    const selector: RouteSelector = { select: async () => [{ name: "r0" }] };
    const make = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `r${index}`, description: `route ${index}`, retriever }));
    expect(() => createRouterRetriever({ routes: [], selector })).toThrow(RangeError);
    expect(() => createRouterRetriever({ routes: make(33), selector })).toThrow(RangeError);
    expect(() => createRouterRetriever({ routes: make(32), selector })).not.toThrow();
    expect(() => createRouterRetriever({ routes: [...make(1), ...make(1)], selector })).toThrow(/duplicate/i);
    expect(() => createRouterRetriever({ routes: make(2), selector, fallback: "nope" })).toThrow(/fallback/i);
    expect(() => createRouterRetriever({ routes: make(2), selector, multi: { maxRoutes: 0 } })).toThrow(RangeError);
    expect(() => createRouterRetriever({ routes: make(2), selector, multi: { maxRoutes: 33 } })).toThrow(RangeError);
  });

  it("caps descriptions and names, and requires a retriever with invoke", async () => {
    const { createRouterRetriever, QUERY_ROUTER_MAX_DESCRIPTION_LENGTH } = await load();
    const retriever: Retriever = { invoke: async () => [] };
    const selector: RouteSelector = { select: async () => [] };
    const at = "x".repeat(QUERY_ROUTER_MAX_DESCRIPTION_LENGTH);
    expect(() => createRouterRetriever({ routes: [{ name: "a", description: at, retriever }], selector })).not.toThrow();
    expect(() => createRouterRetriever({ routes: [{ name: "a", description: `${at}x`, retriever }], selector })).toThrow(RangeError);
    expect(() => createRouterRetriever({ routes: [{ name: "a", description: " ", retriever }], selector })).toThrow(TypeError);
    expect(() => createRouterRetriever({ routes: [{ name: "has space", description: "d", retriever }], selector })).toThrow(TypeError);
    expect(() => createRouterRetriever({ routes: [{ name: "a", description: "d", retriever: {} as Retriever }], selector })).toThrow(TypeError);
  });

  it("validates a custom selector's answer: unknown names are dropped, duplicates collapse, the cap applies", async () => {
    const { createRouterRetriever } = await load();
    const all = await routes();
    const selector: RouteSelector = {
      select: async () => [{ name: "ghost" }, { name: "docs", score: 0.4 }, { name: "docs" }, { name: "billing", reason: "r" }, { name: "tickets" }]
    };
    const router = createRouterRetriever({ routes: all, selector, multi: { maxRoutes: 2 } });
    expect(await router.route("q")).toEqual({ routes: [{ name: "docs", score: 0.4 }, { name: "billing", reason: "r" }], fallback: false });
  });

  it("passes the route list, maxRoutes and the signal to the selector, but never the retrievers", async () => {
    const { createRouterRetriever } = await load();
    const select = vi.fn<RouteSelector["select"]>(async () => [{ name: "docs" }]);
    const controller = new AbortController();
    const router = createRouterRetriever({ routes: await routes(), selector: { select }, signal: controller.signal });
    await router.route("q");
    const request = select.mock.calls[0]![0];
    expect(request.query).toBe("q");
    expect(request.maxRoutes).toBe(1);
    expect(request.routes).toEqual([
      { name: "billing", description: "invoice billing refund charge questions" },
      { name: "tickets", description: "crash error bug reports with stack traces" },
      { name: "docs", description: "install setup configure guide" }
    ]);
    expect(request.signal?.aborted).toBe(false);
  });

  it("an already-aborted lifetime signal rejects before the selector runs", async () => {
    const { createRouterRetriever } = await load();
    const select = vi.fn<RouteSelector["select"]>(async () => [{ name: "docs" }]);
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);
    const router = createRouterRetriever({ routes: await routes(), selector: { select }, signal: controller.signal });
    await expect(router.invoke("q")).rejects.toBe(reason);
    expect(select).not.toHaveBeenCalled();
  });

  it("aborting during a hanging model call rejects with the abort reason and never falls back", async () => {
    const { createRouterRetriever, llmSelector } = await load();
    const controller = new AbortController();
    const generate = vi.fn((_request: ModelRequest) => new Promise<ModelResponse>(() => undefined));
    const provider: ModelProvider = { id: "hang", supports: ["text"], generate };
    const fallbackInvoke = vi.fn(async () => []);
    const all = await routes();
    all[2] = { ...all[2]!, retriever: { invoke: fallbackInvoke } };
    const router = createRouterRetriever({ routes: all, selector: llmSelector({ provider }), fallback: "docs" });
    const reason = new Error("user cancelled");
    const pending = router.invoke("q", { signal: controller.signal });
    await vi.waitFor(() => expect(generate).toHaveBeenCalled());
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(fallbackInvoke).not.toHaveBeenCalled();
  });

  it("aborting during a hanging retriever rejects with the abort reason", async () => {
    const { createRouterRetriever } = await load();
    const controller = new AbortController();
    const invoke = vi.fn(() => new Promise<RetrieverDocument[]>(() => undefined));
    const router = createRouterRetriever({
      routes: [{ name: "slow", description: "slow source", retriever: { invoke } }],
      selector: { select: async () => [{ name: "slow" }] }
    });
    const pending = router.invoke("q", { signal: controller.signal });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
  });

  it("never puts the query text in errors from bad queries or bad retriever data", async () => {
    const { createRouterRetriever } = await load();
    const router = createRouterRetriever({
      routes: [{ name: "bad", description: "returns junk", retriever: { invoke: async () => [{ pageContent: 4111 }] as unknown as RetrieverDocument[] } }],
      selector: { select: async () => [{ name: "bad" }] }
    });
    const junk = await router.invoke(SECRET_QUERY).catch((caught: unknown) => caught);
    expect(junk).toBeInstanceOf(TypeError);
    expect((junk as Error).message).not.toContain("4111");
    await expect(router.invoke(123 as unknown as string)).rejects.toThrow(TypeError);
    await expect(router.invoke("   ")).rejects.toThrow(TypeError);
  });

  it("a selector that throws an abort-shaped error after the signal fires is not treated as a fallback", async () => {
    const { createRouterRetriever } = await load();
    const controller = new AbortController();
    const fallbackInvoke = vi.fn(async () => []);
    const router = createRouterRetriever({
      routes: [{ name: "only", description: "the only source", retriever: { invoke: fallbackInvoke } }],
      selector: { select: async () => { controller.abort(); throw new DOMException("aborted", "AbortError"); } },
      fallback: "only",
      signal: controller.signal
    });
    const error = await router.invoke("q").catch((caught: unknown) => caught);
    expect(controller.signal.aborted).toBe(true);
    expect(error).toBe(controller.signal.reason);
    expect(fallbackInvoke).not.toHaveBeenCalled();
  });
});
