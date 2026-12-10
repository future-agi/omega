import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { createOmega } from "./framework.js";
import { createVertexEmbedder, DEFAULT_VERTEX_EMBEDDING_MODEL, type BatchMemoryEmbedder } from "./vertex-embedder.js";
import { createAzureOpenAIEmbedder } from "./azure-openai-embedder.js";
import { EmbeddingSendRefusal } from "./embedder-pre-send-gate.js";
import { toFutureAgiTraceRequest } from "./futureagi-spans.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport } from "./tracing.js";
import type { TraceEvent } from "./types.js";

const INPUTS = ["copper", "silver", "gold", "platinum", "bronze"].map((metal) => `PRIVATE-EMBEDDING-INPUT ${metal} ledger`);
const VECTOR = [0.12591234567, 0.59123456789, 0.89123456789];
const FAILURE = "PRIVATE-EMBEDDING-FAILURE with input and response details";
const AZURE_DEPLOYMENT = "fixture-embedding-deployment";
const AZURE_MODEL = "text-embedding-3-small";
type Provider = "vertex" | "azure";
type Reply = Record<string, unknown>;
const providerName = (provider: Provider) => provider === "vertex" ? "gcp.vertex_ai" : "azure.ai.openai";
const modelName = (provider: Provider) => provider === "vertex" ? DEFAULT_VERTEX_EMBEDDING_MODEL : AZURE_MODEL;
const embeddingEvents = (events: readonly TraceEvent[]) => events.filter((event) => event.kind === "model.embedded");
const embeddingSpans = (events: readonly TraceEvent[]) => toOpenTelemetryGenAIExport(events).spans
  .filter((span) => span.attributes["gen_ai.operation.name"] === "embeddings");
const futureSpans = (events: readonly TraceEvent[]) => toFutureAgiTraceRequest(events, { captureContent: true }).resourceSpans
  .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
  .filter((span) => span.name.startsWith("embeddings "));

function fixture(provider: Provider, options: {
  model?: string; noModel?: boolean; failure?: "network" | "http" | "shape";
  mutate?: (body: Reply) => Reply;
} = {}) {
  const requests: number[] = [];
  const fallbacks: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as { input?: string[]; instances?: unknown[] };
    const count = (provider === "vertex" ? request.instances! : request.input!).length;
    requests.push(count);
    if (options.failure === "network") throw new Error(FAILURE);
    if (options.failure === "http") return new Response(FAILURE, { status: 503 });
    const vector = options.failure === "shape" ? [VECTOR[0]!] : VECTOR;
    const body: Reply = provider === "vertex"
      ? { predictions: Array.from({ length: count }, (_, index) => ({ embeddings: {
        values: vector, statistics: { token_count: index + 3 }
      } })) }
      : { data: Array.from({ length: count }, (_, index) => ({ index, embedding: vector })),
        usage: { prompt_tokens: count * 7, total_tokens: 999 } };
    const response = new Response("{}", { headers: { "content-type": "application/json" } });
    // Preserve prototypes in adversarial fixtures; JSON serialization would discard them.
    Object.defineProperty(response, "json", { value: async () => options.mutate?.(body) ?? body });
    return response;
  };
  const shared = { dimensions: 3, maxBatch: 2, timeoutMs: 0, fetch: fetchImpl,
    onFallback: (reason: string) => { fallbacks.push(reason); } };
  const embedder: BatchMemoryEmbedder = provider === "vertex"
    ? createVertexEmbedder({ ...shared, project: "fixture-project", getToken: () => "fixture-access",
      ...(options.model === undefined ? {} : { model: options.model }) })
    : createAzureOpenAIEmbedder({ ...shared, endpoint: "https://fixture.openai.azure.com",
      deployment: AZURE_DEPLOYMENT, apiKey: "fixture-access",
      ...(options.noModel ? {} : { model: options.model ?? AZURE_MODEL }) });
  return { embedder, requests, fallbacks };
}

async function runEmbedding(body: () => Promise<unknown>, trace = new InMemoryTraceSink(), memory?: InMemoryMemoryStore) {
  const host = scriptedModel({ id: "embedding-fixture", turns: [async () => { await body(); return "done"; }] });
  const agent = { id: "embedder", name: "Embedder", model: host.id, instructions: "Run the fixture.", memory: { enabled: false } };
  const app = createOmega({ providers: [host], agents: [agent], defaultAgent: agent.id, trace,
    ...(memory === undefined ? {} : { memory }), contextCapture: "off", autoTracing: false });
  await app.run("Run the fixture.");
  return trace;
}

function expectNoEmbeddingContent(events: readonly TraceEvent[]) {
  for (const value of [embeddingEvents(events), toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }),
    toFutureAgiTraceRequest(events, { captureContent: true })]) {
    const text = JSON.stringify(value);
    for (const forbidden of [...INPUTS, FAILURE, ...VECTOR.map(String)]) expect(text).not.toContain(forbidden);
  }
}

function expectUsage(events: readonly TraceEvent[], expected: number | undefined) {
  const spans = embeddingSpans(events);
  const future = futureSpans(events);
  expect(embeddingEvents(events)).toHaveLength(1);
  expect(spans).toHaveLength(1);
  expect(future).toHaveLength(1);
  expect(spans[0]!.status).toEqual({ code: "OK" });
  const attrs = new Map(future[0]!.attributes.map(({ key, value }) => [key, value]));
  if (expected === undefined) {
    expect(embeddingEvents(events)[0]!.data).not.toHaveProperty("inputTokens");
    expect(spans[0]!.attributes).not.toHaveProperty("gen_ai.usage.input_tokens");
    expect(attrs.has("gen_ai.usage.input_tokens")).toBe(false);
  } else {
    expect(embeddingEvents(events)[0]!.data.inputTokens).toBe(expected);
    expect(spans[0]!.attributes["gen_ai.usage.input_tokens"]).toBe(expected);
    expect(attrs.get("gen_ai.usage.input_tokens")).toEqual({ intValue: String(expected) });
  }
  expectNoEmbeddingContent(events);
}

for (const provider of ["vertex", "azure"] as const) describe(`GenAI ${provider} embedding spans`, () => {
  it("exports memory index batches as one CLIENT span per physical request in both exporters", async () => {
    const { embedder, requests, fallbacks } = fixture(provider);
    const memory = new InMemoryMemoryStore({ embedder });
    for (const content of INPUTS) await memory.put({ scope: "agent", agentId: "embedder", content, tags: [], importance: 0.5 });
    // Warm the app's actual memory index within a run, without copying the private corpus into a model prompt.
    let indexed = 0;
    const trace = await runEmbedding(async () => { indexed = await memory.refreshRetrievalIndex(); }, undefined, memory);
    expect(indexed).toBe(INPUTS.length);
    expect(requests).toEqual([2, 2, 1]);
    expect(fallbacks).toEqual([]);
    const events = embeddingEvents(trace.events);
    const spans = embeddingSpans(trace.events);
    const future = futureSpans(trace.events);
    const root = toOpenTelemetryGenAIExport(trace.events).spans.find((span) => span.name === "invoke_agent embedder")!;
    const futureRoot = toFutureAgiTraceRequest(trace.events).resourceSpans
      .flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
      .find((span) => span.name === "invoke_agent embedder")!;
    expect(events).toHaveLength(3);
    expect(spans).toHaveLength(3);
    expect(future).toHaveLength(3);
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(3);
    spans.forEach((span, index) => {
      const count = requests[index]!;
      const tokens = provider === "vertex" ? (count === 2 ? 7 : 3) : count * 7;
      expect(events[index]!.data).toMatchObject({ providerName: providerName(provider), requestModel: modelName(provider),
        inputCount: count, inputTokens: tokens, failed: false });
      expect(span).toMatchObject({ name: `embeddings ${modelName(provider)}`, kind: "CLIENT", traceId: root.traceId,
        parentSpanId: root.spanId, status: { code: "OK" }, attributes: {
          "gen_ai.operation.name": "embeddings", "gen_ai.provider.name": providerName(provider),
          "gen_ai.request.model": modelName(provider), "omega.embeddings.input_count": count, "gen_ai.usage.input_tokens": tokens
        } });
      expect(Date.parse(span.startTime)).toBeGreaterThanOrEqual(Date.parse(root.startTime));
      expect(Date.parse(span.endTime)).toBeGreaterThanOrEqual(Date.parse(span.startTime));
      expect(Date.parse(span.endTime)).toBeLessThanOrEqual(Date.parse(root.endTime));
      expect(future[index]).toMatchObject({ name: span.name, kind: 3, traceId: futureRoot.traceId,
        parentSpanId: futureRoot.spanId, status: { code: 1 } });
      const attrs = new Map(future[index]!.attributes.map(({ key, value }) => [key, value]));
      expect(attrs.get("gen_ai.provider.name")).toEqual({ stringValue: providerName(provider) });
      expect(attrs.get("gen_ai.request.model")).toEqual({ stringValue: modelName(provider) });
      expect(attrs.get("omega.embeddings.input_count")).toEqual({ intValue: String(count) });
      expect(attrs.get("gen_ai.usage.input_tokens")).toEqual({ intValue: String(tokens) });
      expect([...attrs.keys()].some((key) => key.startsWith("llm.") || key === "input.value" || key === "output.value")).toBe(false);
    });
    expectNoEmbeddingContent(trace.events);
  });

  for (const failure of ["network", "http", "shape"] as const) it(`records ${failure} failures as ERROR without message text in either exporter`, async () => {
    const { embedder, requests, fallbacks } = fixture(provider, { failure });
    const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
    expect(requests).toEqual([1]);
    expect(fallbacks).toHaveLength(1);
    expect(embeddingEvents(trace.events)).toHaveLength(1);
    const spans = embeddingSpans(trace.events);
    const future = futureSpans(trace.events);
    expect(spans).toHaveLength(1);
    expect(future).toHaveLength(1);
    expect(spans[0]).toMatchObject({ kind: "CLIENT", status: { code: "ERROR" }, attributes: {
      "gen_ai.provider.name": providerName(provider), "omega.embeddings.input_count": 1, "error.type": "embedding_error"
    } });
    expect(spans[0]!.status).not.toHaveProperty("message");
    expect(future[0]!.status).toEqual({ code: 2 });
    expect(future[0]!.attributes).toContainEqual({ key: "error.type", value: { stringValue: "embedding_error" } });
    expectNoEmbeddingContent(trace.events);
  });

  it("counts no cache hits, duplicates or empty inputs as physical requests", async () => {
    const { embedder, requests } = fixture(provider);
    const trace = await runEmbedding(async () => {
      await embedder.embedBatch([INPUTS[0]!, INPUTS[0]!, "   "]);
      await embedder.embed(INPUTS[0]!);
    });
    expect(requests).toEqual([1]);
    expect(embeddingEvents(trace.events)).toHaveLength(1);
    expect(embeddingSpans(trace.events)).toHaveLength(1);
    expect(futureSpans(trace.events)).toHaveLength(1);
  });

  it("CONTROL records nothing outside a run before or after a run settles", async () => {
    const { embedder, requests } = fixture(provider);
    const trace = new InMemoryTraceSink();
    await embedder.embed(INPUTS[0]!);
    await runEmbedding(async () => undefined, trace);
    const before = [...trace.events];
    await embedder.embed(INPUTS[1]!);
    expect(requests).toEqual([1, 1]);
    expect(trace.events).toEqual(before);
    expect(embeddingEvents(trace.events)).toEqual([]);
    expect(embeddingSpans(trace.events)).toEqual([]);
    expect(futureSpans(trace.events)).toEqual([]);
  });

  it("CONTROL preserves admission refusals without fetch, fallback or an embedding event", async () => {
    const { embedder, requests, fallbacks } = fixture(provider);
    const trace = await runEmbedding(async () => {
      await expect(embedder.embed(INPUTS[0]!, undefined, { beforeSend: () => { throw new Error(FAILURE); } }))
        .rejects.toBeInstanceOf(EmbeddingSendRefusal);
    });
    expect(requests).toEqual([]);
    expect(fallbacks).toEqual([]);
    expect(embeddingEvents(trace.events)).toEqual([]);
    expect(embeddingSpans(trace.events)).toEqual([]);
    expect(futureSpans(trace.events)).toEqual([]);
  });

  for (const usage of ["missing", "inherited-container", "inherited-count", "zero", "negative", "fractional", "unsafe"] as const) {
    it(`handles ${usage} response usage without guessing or inheriting token counts`, async () => {
      const { embedder, fallbacks } = fixture(provider, { mutate: (body) => {
        const token = usage === "zero" ? 0 : usage === "negative" ? -1 : usage === "fractional" ? 1.5 : Number.MAX_SAFE_INTEGER + 1;
        if (provider === "vertex") {
          const predictions = body.predictions as Array<{ embeddings: Reply }>;
          for (const prediction of predictions) {
            const embeddings = prediction.embeddings;
            delete embeddings.statistics;
            if (usage === "inherited-container") Object.setPrototypeOf(embeddings, { statistics: { token_count: 99117 } });
            else if (usage === "inherited-count") embeddings.statistics = Object.create({ token_count: 99117 });
            else if (usage !== "missing") embeddings.statistics = { token_count: token };
          }
        } else {
          delete body.usage;
          if (usage === "inherited-container") Object.setPrototypeOf(body, { usage: { prompt_tokens: 99117 } });
          else if (usage === "inherited-count") body.usage = Object.create({ prompt_tokens: 99117 });
          else if (usage !== "missing") body.usage = { prompt_tokens: token };
        }
        return body;
      } });
      const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
      expect(fallbacks).toEqual([]);
      expectUsage(trace.events, usage === "zero" ? 0 : undefined);
    });
  }

  it("bounds request model ids without leaking invalid names in either exporter", async () => {
    for (const model of ["model with spaces", "https://example.invalid/model", `model-${"x".repeat(200)}`]) {
      const { embedder } = fixture(provider, { model });
      const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
      const spans = embeddingSpans(trace.events);
      const future = futureSpans(trace.events);
      expect(spans).toHaveLength(1);
      expect(future).toHaveLength(1);
      expect(spans[0]!.name).toBe("embeddings model");
      expect(spans[0]!.attributes).not.toHaveProperty("gen_ai.request.model");
      expect(future[0]!.name).toBe("embeddings model");
      expect(future[0]!.attributes.some(({ key }) => key === "gen_ai.request.model")).toBe(false);
      expect(JSON.stringify(embeddingEvents(trace.events))).not.toContain(model);
    }
  });
});

it("uses the Azure deployment as request model when no underlying model is configured", async () => {
  const { embedder } = fixture("azure", { noModel: true });
  const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
  expect(embeddingSpans(trace.events)).toHaveLength(1);
  expect(embeddingSpans(trace.events)[0]!.attributes["gen_ai.request.model"]).toBe(AZURE_DEPLOYMENT);
  expect(futureSpans(trace.events)[0]!.attributes).toContainEqual({ key: "gen_ai.request.model", value: { stringValue: AZURE_DEPLOYMENT } });
});
