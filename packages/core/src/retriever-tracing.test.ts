import { describe, expect, it } from "vitest";
import { InMemoryTraceSink, InMemoryVectorStore, asRetriever, createBM25Retriever, createContextualCompressionRetriever,
  createMultiQueryRetriever, createSelfQueryRetriever, runAgent, synthesizeResponse, toOpenTelemetryGenAIExport, toOpenTelemetryGenAISpans,
  traceRetriever, type TraceEvent, type ToolDefinition } from "./index.js";
import { functionModel, scriptedModel } from "./testing/scripted-model.js";
import { runWithActiveEmbeddingRecorder } from "./trace-context/active-embedding-recorder.js";

// One token per code point keeps the prompt budget exact.
const chars = { encode: (text: string) => Array.from(text), decode: (tokens: readonly string[]) => tokens.join("") };
const PRIVATE_QUERY = "PRIVATE-QUERY about quarterly revenue";
const PRIVATE_DOC = "PRIVATE-DOC confidential board minutes";

// Deterministic fixture embedder: one axis per letter group, so ranking is stable and offline.
const embedder = {
  dimensions: 3,
  async embedBatch(texts: readonly string[]): Promise<number[][]> {
    return texts.map((text) => {
      const lower = text.toLowerCase();
      return [lower.includes("alpha") ? 1 : 0, lower.includes("beta") ? 1 : 0, lower.includes("private") ? 1 : 0.1];
    });
  }
};

async function fixtureStore(): Promise<InMemoryVectorStore> {
  const store = new InMemoryVectorStore({ embedder });
  await store.addDocuments([
    { pageContent: "alpha notes", metadata: {} }, { pageContent: "beta notes", metadata: {} },
    { pageContent: PRIVATE_DOC, metadata: { secret: "PRIVATE-DOC-METADATA" } }
  ], { ids: ["PRIVATE-DOC-ID-1", "d2", "d3"] });
  return store;
}

async function runTool(body: () => Promise<unknown>) {
  const sink = new InMemoryTraceSink();
  const tool: ToolDefinition = { name: "work", description: "Run fixture work.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: async () => { await body(); return "completed"; } };
  const model = scriptedModel({ id: "retriever-fixture", turns: [
    { toolCalls: [{ id: "work-call", name: "work", arguments: {} }] }, "done"
  ] });
  await runAgent({ name: "Retriever fixture", instructions: "Run work.", model: model.id, tools: [tool], memory: false },
    "Run work.", { providers: [model], trace: sink, autoTracing: false });
  return sink;
}
const scoped = <T>(sink: InMemoryTraceSink, body: () => Promise<T>) =>
  runWithActiveEmbeddingRecorder(sink, "trace_retriever", "run_retriever", body);

const retrieverEvents = (sink: InMemoryTraceSink) => sink.events.filter((event) => event.kind.startsWith("retriever."));
const ofKind = (events: readonly TraceEvent[], kind: string) => events.filter((event) => event.kind === kind);
const spanNamed = (events: readonly TraceEvent[], name: string) =>
  toOpenTelemetryGenAISpans(events).filter((span) => span.name === name);

describe("retriever tracing", () => {
  it("asRetriever inside a tool run records retriever.started and retriever.finished with k, query length and result count", async () => {
    const store = await fixtureStore();
    const sink = await runTool(() => asRetriever(store, { k: 2, searchType: "similarity" }).invoke("alpha"));
    const events = retrieverEvents(sink);
    expect(events.map((event) => event.kind)).toEqual(["retriever.started", "retriever.finished"]);
    expect(events[0]!.data).toMatchObject({ stage: "retrieve", retriever: "vector_store", k: 2, searchType: "similarity", queryLength: 5 });
    expect(events[1]!.data).toMatchObject({ stage: "retrieve", retriever: "vector_store", k: 2, queryLength: 5,
      status: "OK", resultCount: 2, startedEventId: events[0]!.id });
    expect(typeof events[1]!.data.durationMs).toBe("number");
  });

  it("retriever events carry the query length but not the query text or document content", async () => {
    const store = await fixtureStore();
    const sink = await runTool(async () => {
      await asRetriever(store, { k: 3 }).invoke(PRIVATE_QUERY);
      await createBM25Retriever([{ pageContent: PRIVATE_DOC, metadata: { secret: "PRIVATE-DOC-METADATA" }, id: "PRIVATE-DOC-ID-2" }])
        .invoke("confidential PRIVATE-QUERY");
    });
    const events = retrieverEvents(sink);
    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events[0]!.data.queryLength).toBe(PRIVATE_QUERY.length);
    const exported = toOpenTelemetryGenAIExport(sink.events, { eventDataAllowlist: "all" });
    for (const text of [JSON.stringify(events), JSON.stringify(exported)]) {
      expect(text).not.toContain("PRIVATE-QUERY");
      expect(text).not.toContain("PRIVATE-DOC");
    }
  });

  it("a failing retriever records retriever.failed with status ERROR and a fixed errorType, and rethrows the original error", async () => {
    const failure = new Error("PRIVATE-DOC backend exploded");
    const sink = new InMemoryTraceSink();
    const wrapped = traceRetriever({ invoke: async () => { throw failure; } }, { name: "flaky" });
    const caught = await scoped(sink, () => wrapped.invoke(PRIVATE_QUERY)).catch((error: unknown) => error);
    expect(caught).toBe(failure);
    const events = retrieverEvents(sink);
    expect(events.map((event) => event.kind)).toEqual(["retriever.started", "retriever.failed"]);
    expect(events[1]!.data).toMatchObject({ status: "ERROR", errorType: "retriever_error", retriever: "flaky", startedEventId: events[0]!.id });
    expect(JSON.stringify(events)).not.toContain("exploded");
    const [span] = spanNamed(sink.events, "retrieval flaky");
    expect(span?.status.code).toBe("ERROR");
    expect(span?.attributes["error.type"]).toBe("retriever_error");
  });

  it("outside a run traceRetriever and asRetriever record nothing and return the same documents", async () => {
    const store = await fixtureStore();
    const plain = await asRetriever(store, { k: 2 }).invoke("alpha");
    const docs = [{ pageContent: "x", metadata: {} }];
    const traced = traceRetriever({ invoke: async () => docs });
    expect(await traced.invoke("alpha")).toBe(docs);
    expect(plain).toHaveLength(2);
    expect(plain[0]!.pageContent).toBe("alpha notes");
    // Outside a run the wrapper hands back the retriever's own promise, so there is nothing to record into.
    const pending = Promise.resolve(docs);
    expect(traceRetriever({ invoke: () => pending }).invoke("alpha")).toBe(pending);
  });

  it("the OTel export has a retrieval span parented to the tool span with the mapped retrieval attributes", async () => {
    const store = await fixtureStore();
    const sink = await runTool(() => asRetriever(store, { k: 2 }).invoke("alpha"));
    const spans = toOpenTelemetryGenAISpans(sink.events);
    const tool = spans.find((span) => span.name === "execute_tool work")!;
    const retrieval = spans.find((span) => span.name === "retrieval vector_store")!;
    expect(retrieval).toBeDefined();
    expect(retrieval.parentSpanId).toBe(tool.spanId);
    expect(retrieval.status.code).toBe("OK");
    expect(retrieval.attributes).toMatchObject({
      "gen_ai.operation.name": "retrieval", "omega.retrieval.retriever": "vector_store", "omega.retrieval.top_k": 2,
      "omega.retrieval.query_length": 5, "omega.retrieval.document_count": 2, "omega.event.kind": "retriever.started"
    });
    expect(typeof retrieval.attributes.latencyMs).toBe("number");
    const exported = toOpenTelemetryGenAIExport(sink.events);
    expect(exported.spans.find((span) => span.name === "retrieval vector_store")?.attributes)
      .toMatchObject({ "omega.retrieval.retriever": "vector_store", "omega.retrieval.top_k": 2, "omega.retrieval.document_count": 2 });
  });

  it("a multi-query retriever records a query_transform child and one retrieval child per query under its own span", async () => {
    const store = await fixtureStore();
    const provider = functionModel({ respond: () => "alpha one\nbeta two" });
    const sink = new InMemoryTraceSink();
    await scoped(sink, () => createMultiQueryRetriever({ provider, retriever: asRetriever(store, { k: 1 }), queryCount: 2 }).invoke("alpha"));
    const spans = toOpenTelemetryGenAISpans(sink.events);
    const outer = spans.find((span) => span.name === "retrieval multi_query")!;
    expect(outer).toBeDefined();
    const children = spans.filter((span) => span.parentSpanId === outer.spanId);
    const transform = children.filter((span) => span.name === "query_transform multi_query");
    const retrieval = children.filter((span) => span.name === "retrieval vector_store");
    expect(transform).toHaveLength(1);
    expect(transform[0]!.attributes["omega.retrieval.document_count"]).toBe(3);
    expect(retrieval).toHaveLength(3);
  });

  it("contextual compression records a rerank child span with input and output document counts", async () => {
    const store = await fixtureStore();
    const compressor = { async compress(docs: { pageContent: string; metadata: Record<string, unknown> }[]) { return docs.slice(0, 1); } };
    const sink = new InMemoryTraceSink();
    await scoped(sink, () => createContextualCompressionRetriever({ baseRetriever: asRetriever(store, { k: 3 }), compressor }).invoke("alpha"));
    const spans = toOpenTelemetryGenAISpans(sink.events);
    const outer = spans.find((span) => span.name === "retrieval contextual_compression")!;
    expect(outer).toBeDefined();
    const rerank = spans.find((span) => span.name === "rerank contextual_compression")!;
    expect(rerank).toBeDefined();
    expect(rerank.parentSpanId).toBe(outer.spanId);
    expect(rerank.attributes).toMatchObject({ "gen_ai.operation.name": "rerank", "omega.retrieval.input_count": 3, "omega.retrieval.document_count": 1 });
    expect(spans.find((span) => span.name === "retrieval vector_store")?.parentSpanId).toBe(outer.spanId);
  });

  it("synthesizeResponse inside a run records a synthesize span with the input document count", async () => {
    const model = functionModel({ respond: () => "the answer" });
    const sink = new InMemoryTraceSink();
    const docs = [{ pageContent: "one", metadata: {} }, { pageContent: PRIVATE_DOC, metadata: {} }];
    const result = await scoped(sink, () => synthesizeResponse(PRIVATE_QUERY, docs, { model, maxInputTokens: 10_000, tokenizer: chars }));
    expect(result.answer).toBe("the answer");
    const [span] = spanNamed(sink.events, "synthesize response_synthesis");
    expect(span).toBeDefined();
    expect(span!.attributes).toMatchObject({ "gen_ai.operation.name": "synthesize", "omega.retrieval.input_count": 2,
      "omega.retrieval.query_length": PRIVATE_QUERY.length });
    expect(JSON.stringify(sink.events)).not.toContain("PRIVATE-");
  });

  it("traceRetriever records a custom retriever under its name and rejects a name that is not a bounded token with a TypeError", async () => {
    const sink = new InMemoryTraceSink();
    const custom = traceRetriever({ invoke: async (query: string) => [query, "b", "c"] }, { name: "my-index" });
    expect(await scoped(sink, () => custom.invoke("hello"))).toEqual(["hello", "b", "c"]);
    const [started, finished] = retrieverEvents(sink);
    expect(started!.data).toMatchObject({ retriever: "my-index", stage: "retrieve", queryLength: 5 });
    expect(finished!.data).toMatchObject({ resultCount: 3, status: "OK" });
    expect(spanNamed(sink.events, "retrieval my-index")).toHaveLength(1);
    const defaulted = new InMemoryTraceSink();
    await scoped(defaulted, () => traceRetriever({ invoke: async () => [] }).invoke("q"));
    expect(retrieverEvents(defaulted)[0]!.data.retriever).toBe("custom");
    for (const name of ["", "has space", "x".repeat(65), "bad/name", 7 as unknown as string]) {
      expect(() => traceRetriever({ invoke: async () => [] }, { name })).toThrow(TypeError);
    }
    expect(() => traceRetriever({ invoke: async () => [] }, { name: "has space PRIVATE-NAME" })).toThrow(/^(?!.*PRIVATE-NAME)/);
    expect(() => traceRetriever({} as { invoke(query: string): Promise<unknown[]> })).toThrow(TypeError);
  });

  it("a retrieval span whose parent span is not yet exported keeps that parent in a joined trace", async () => {
    const sink = new InMemoryTraceSink();
    await scoped(sink, () => traceRetriever({ invoke: async () => [] }, { name: "joined" }).invoke("q"));
    const started = ofKind(sink.events, "retriever.started")[0]!;
    const pending = "span_abcdef01";
    const rewritten: TraceEvent[] = [
      { id: "evt_run", traceId: started.traceId, runId: started.runId, kind: "run.started", timestamp: "2026-01-01T00:00:00.000Z",
        data: { agentId: "a", traceParent: { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "00f067aa0ba902b7" } } },
      { ...started, timestamp: "2026-01-01T00:00:01.000Z", data: { ...started.data, parentSpanId: pending } },
      ...sink.events.filter((event) => event.kind === "retriever.finished")
        .map((event) => ({ ...event, timestamp: "2026-01-01T00:00:02.000Z" }))
    ];
    const span = toOpenTelemetryGenAISpans(rewritten).find((candidate) => candidate.name === "retrieval joined")!;
    expect(span).toBeDefined();
    expect(span.parentSpanId).toBe(pending);
  });

  it("a traceRetriever name error says the name starts with a letter or digit and does not echo it", () => {
    expect(() => traceRetriever({ invoke: async () => [] }, { name: "-PRIVATE-NAME" }))
      .toThrow("starting with a letter or digit, and must not look like a secret");
    expect(() => traceRetriever({ invoke: async () => [] }, { name: "-PRIVATE-NAME" })).toThrow(/^(?!.*PRIVATE-NAME)/);
  });

  it("a self-query retriever with enableLimit records no top_k, since the planner's limit can replace k", async () => {
    const store = await fixtureStore();
    const provider = functionModel({ respond: () => JSON.stringify({ query: "alpha", limit: 1 }) });
    const retriever = createSelfQueryRetriever({
      provider, vectorStore: store, documentContents: "Fixture notes",
      attributes: [{ name: "year", description: "Release year", type: "number" }], k: 3, enableLimit: true
    });
    const sink = new InMemoryTraceSink();
    expect(await scoped(sink, () => retriever.invoke("alpha"))).toHaveLength(1);
    const [outer] = spanNamed(sink.events, "retrieval self_query");
    expect(outer).toBeDefined();
    expect(outer!.attributes["omega.retrieval.document_count"]).toBe(1);
    expect(outer!.attributes["omega.retrieval.top_k"]).toBeUndefined();
  });
});
