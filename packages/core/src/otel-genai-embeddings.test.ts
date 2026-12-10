import { describe, expect, it } from "vitest";
import { createOmega } from "./framework.js";
import { createOpenAIEmbedder, OPENAI_EMBEDDING_DEFAULT_MODEL } from "./openai-embedder.js";
import { createBedrockEmbedder } from "./bedrock-embedder.js";
import { createWatsonxEmbedder } from "./watsonx-embedder.js";
import { createGeminiEmbedder } from "./gemini-embedder.js";
import { createCloudflareEmbedder, CLOUDFLARE_EMBEDDING_DEFAULT_MODEL } from "./cloudflare-embedder.js";
import { EmbeddingSendRefusal } from "./embedder-pre-send-gate.js";
import { toFutureAgiTraceRequest } from "./futureagi-spans.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink, toOpenTelemetryGenAIExport, toOpenTelemetryGenAISpans } from "./tracing.js";
import type { JsonObject, TraceEvent } from "./types.js";

const INPUTS = ["PRIVATE-EMBEDDING-INPUT copper ledger", "PRIVATE-EMBEDDING-INPUT silver ledger"];
const VECTOR = [0.12591234567, 0.59123456789, 0.89123456789];
const FAILURE = "PRIVATE-EMBEDDING-FAILURE with input and response details";
const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" }
});
const embeddingSpans = (events: readonly TraceEvent[]) => toOpenTelemetryGenAIExport(events).spans
  .filter((span) => span.attributes["gen_ai.operation.name"] === "embeddings");

async function runEmbedding(body: () => Promise<unknown>, trace = new InMemoryTraceSink()) {
  const host = scriptedModel({ id: "embedding-fixture", turns: [async () => { await body(); return "done"; }] });
  const agent = { id: "embedder", name: "Embedder", model: host.id, instructions: "Run the fixture.", memory: { enabled: false } };
  const app = createOmega({ providers: [host], agents: [agent], defaultAgent: agent.id, trace, contextCapture: "off" });
  await app.run("Run the fixture.");
  return trace;
}

function openaiFixture(usage: unknown = { prompt_tokens: 7, total_tokens: 7 }, fail = false) {
  const requests: number[] = [];
  const embedder = createOpenAIEmbedder({ dimensions: 3, maxBatch: 1, timeoutMs: 0,
    fetch: async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      requests.push(input.length);
      if (fail) throw new Error(FAILURE);
      return jsonResponse({ data: input.map((_, index) => ({ index, embedding: VECTOR })),
        ...(usage == null ? {} : { usage }) });
    }
  });
  return { embedder, requests };
}

function expectNoEmbeddingContent(value: unknown) {
  const text = JSON.stringify(value);
  for (const forbidden of [...INPUTS, FAILURE, ...VECTOR.map(String)]) expect(text).not.toContain(forbidden);
}

function syntheticEvents(data: JsonObject): TraceEvent[] {
  return [
    { id: "start", traceId: "trace-embeddings", runId: "run-embeddings", kind: "run.started", timestamp: at(0), data: { agentId: "embedder" } },
    { id: "embedding", traceId: "trace-embeddings", runId: "run-embeddings", kind: "model.embedded" as TraceEvent["kind"], timestamp: at(3), data },
    { id: "finish", traceId: "trace-embeddings", runId: "run-embeddings", kind: "run.finished", timestamp: at(4), data: {} }
  ];
}

function withPollution<T>(fields: Record<string, unknown>, body: () => T): T {
  const descriptors = new Map(Object.keys(fields).map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)]));
  try {
    for (const [key, value] of Object.entries(fields)) {
      Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
    }
    return body();
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  }
}

describe("GenAI core HTTP embedding spans", () => {
  it("exports one CLIENT span per physical OpenAI request with usage, counts, timing and the run parent", async () => {
    const { embedder, requests } = openaiFixture();
    const trace = await runEmbedding(() => embedder.embedBatch(INPUTS));
    expect(requests).toEqual([1, 1]);
    const spans = embeddingSpans(trace.events);
    const root = toOpenTelemetryGenAIExport(trace.events).spans.find((span) => span.name === "invoke_agent embedder")!;
    expect(spans).toHaveLength(requests.length);
    spans.forEach((span, index) => {
      expect(span).toMatchObject({ name: `embeddings ${OPENAI_EMBEDDING_DEFAULT_MODEL}`, kind: "CLIENT",
        parentSpanId: root.spanId, traceId: root.traceId, status: { code: "OK" }, attributes: {
          "gen_ai.operation.name": "embeddings", "gen_ai.provider.name": "openai",
          "gen_ai.request.model": OPENAI_EMBEDDING_DEFAULT_MODEL, "gen_ai.usage.input_tokens": 7,
          "omega.embeddings.input_count": requests[index]
        } });
      expect(Date.parse(span.startTime)).toBeGreaterThanOrEqual(Date.parse(root.startTime));
      expect(Date.parse(span.endTime)).toBeGreaterThanOrEqual(Date.parse(span.startTime));
      expect(Date.parse(span.endTime)).toBeLessThanOrEqual(Date.parse(root.endTime));
    });
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(2);
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has("omega.embeddings.input_count")).toBe(true);
    expectNoEmbeddingContent(toOpenTelemetryGenAIExport(trace.events, { eventDataAllowlist: "all" }));
    expectNoEmbeddingContent(toFutureAgiTraceRequest(trace.events, { captureContent: true }));
  });

  it("omits embedding usage when the response reports none", async () => {
    // null tells the fixture to omit usage entirely; token counts must not be guessed.
    const { embedder } = openaiFixture(null);
    const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).not.toHaveProperty("gen_ai.usage.input_tokens");
  });

  it("marks a failed physical request ERROR with a bounded type and no error message or input", async () => {
    const { embedder, requests } = openaiFixture(null, true);
    const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
    expect(requests).toEqual([1]);
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.status).toEqual({ code: "ERROR" });
    expect(spans[0]!.attributes["error.type"]).toMatch(/^[A-Za-z][A-Za-z0-9_.]{0,63}$/);
    expectNoEmbeddingContent(trace.events.filter((event) => event.kind === ("model.embedded" as TraceEvent["kind"])));
    expectNoEmbeddingContent(toOpenTelemetryGenAIExport(trace.events, { eventDataAllowlist: "all" }));
    expectNoEmbeddingContent(toFutureAgiTraceRequest(trace.events, { captureContent: true }));
  });

  it("does not count cache hits, duplicates or empty inputs as physical embedding requests", async () => {
    const { embedder, requests } = openaiFixture();
    const trace = await runEmbedding(async () => {
      await embedder.embedBatch([INPUTS[0]!, INPUTS[0]!, "   "]);
      await embedder.embed(INPUTS[0]!);
    });
    expect(requests).toEqual([1]);
    expect(embeddingSpans(trace.events)).toHaveLength(1);
  });

  it("CONTROL records no embedding event for requests outside a run", async () => {
    const { embedder, requests } = openaiFixture();
    const trace = new InMemoryTraceSink();
    await embedder.embed(INPUTS[0]!);
    await runEmbedding(async () => undefined, trace);
    const before = [...trace.events];
    await embedder.embed(INPUTS[1]!);
    expect(requests).toEqual([1, 1]);
    expect(trace.events).toEqual(before);
    expect(embeddingSpans(trace.events)).toEqual([]);
  });

  it("CONTROL does not report admission refusals as failed physical requests", async () => {
    const { embedder, requests } = openaiFixture();
    const trace = await runEmbedding(async () => {
      await expect(embedder.embed(INPUTS[0]!, undefined, { beforeSend: () => { throw new Error(FAILURE); } }))
        .rejects.toBeInstanceOf(EmbeddingSendRefusal);
    });
    expect(requests).toEqual([]);
    expect(embeddingSpans(trace.events)).toEqual([]);
  });

  it("CONTROL preserves throwing own beforeSend accessors as admission refusals inside a run without fallback", async () => {
    let requests = 0;
    let fallbacks = 0;
    let reads = 0;
    const embedder = createOpenAIEmbedder({ dimensions: 3, timeoutMs: 0,
      fetch: async () => { requests += 1; return jsonResponse({ data: [{ index: 0, embedding: VECTOR }] }); },
      onFallback: () => { fallbacks += 1; }
    });
    const call = Object.defineProperty({}, "beforeSend", { get: () => { reads += 1; throw new Error(FAILURE); } });
    const trace = await runEmbedding(async () => {
      await expect(embedder.embed(INPUTS[0]!, undefined, call)).rejects.toBeInstanceOf(EmbeddingSendRefusal);
    });
    expect(reads).toBe(1);
    expect(requests).toBe(0);
    expect(fallbacks).toBe(0);
    expect(embeddingSpans(trace.events)).toEqual([]);
  });

  it("uses semantic-convention provider names for Gemini and Cohere on Bedrock without duplicate spans", async () => {
    const gemini = createGeminiEmbedder({ apiKey: "fixture-gemini", dimensions: 3, timeoutMs: 0,
      fetch: async () => jsonResponse({ data: [{ index: 0, embedding: VECTOR }] }) });
    const bedrock = createBedrockEmbedder({ region: "us-east-1", apiKey: "fixture-bedrock", dimensions: 3, timeoutMs: 0,
      model: "cohere.embed-english-v3", fetch: async () => jsonResponse({ embeddings: [VECTOR] }) });
    const trace = await runEmbedding(async () => { await gemini.embed(INPUTS[0]!); await bedrock.embed(INPUTS[1]!); });
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(2);
    expect(spans.map((span) => span.attributes["gen_ai.provider.name"])).toEqual(["gcp.gemini", "aws.bedrock"]);
    expect(spans.map((span) => span.status.code)).toEqual(["OK", "OK"]);
  });

  it("preserves the default Cloudflare model id in embedding names and both exporters", async () => {
    const embedder = createCloudflareEmbedder({ apiToken: "fixture-cloudflare", accountId: "fixture-account", dimensions: 3,
      timeoutMs: 0, fetch: async () => jsonResponse({ success: true, result: { data: [VECTOR] } }) });
    const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: `embeddings ${CLOUDFLARE_EMBEDDING_DEFAULT_MODEL}`, attributes: {
      "gen_ai.provider.name": "cloudflare", "gen_ai.request.model": CLOUDFLARE_EMBEDDING_DEFAULT_MODEL
    } });
    const exported = toFutureAgiTraceRequest(trace.events, { captureContent: true });
    const span = exported.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
      .find((item) => item.name === `embeddings ${CLOUDFLARE_EMBEDDING_DEFAULT_MODEL}`)!;
    expect(span).toBeDefined();
    expect(span.attributes).toContainEqual({ key: "gen_ai.request.model", value: { stringValue: CLOUDFLARE_EMBEDDING_DEFAULT_MODEL } });
    expectNoEmbeddingContent(exported);
  });

  it("bounds embedding model ids and excludes URLs, userinfo, secret shapes and invalid characters", () => {
    const secretShaped = `sk-${"x".repeat(32)}`;
    for (const requestModel of ["https://example.invalid/model", "user:password@host/model", secretShaped,
      `@cf/${"x".repeat(197)}`, "model with spaces", "model?query=value"]) {
      const spans = embeddingSpans(syntheticEvents({ requestModel, inputCount: 1 }));
      expect(spans).toHaveLength(1);
      expect(spans[0]!.name).toBe("embeddings model");
      expect(spans[0]!.attributes).not.toHaveProperty("gen_ai.request.model");
    }
    const requestModel = `@cf/${"x".repeat(196)}`;
    expect(embeddingSpans(syntheticEvents({ requestModel }))[0]).toMatchObject({
      name: `embeddings ${requestModel}`, attributes: { "gen_ai.request.model": requestModel }
    });
  });

  it("keeps embedding payloads out of root timelines even with all event data and Future AGI content enabled", () => {
    const events = syntheticEvents({ providerName: "openai", requestModel: "text-embedding-3-small", inputCount: 2,
      inputTokens: 7, embeddingStartedAt: at(1), embeddingEndedAt: at(3),
      inputs: INPUTS, vectors: [VECTOR], error: FAILURE, "gen_ai.input.messages": INPUTS });
    expect(embeddingSpans(events)).toHaveLength(1);
    expectNoEmbeddingContent(toOpenTelemetryGenAISpans(events));
    expectNoEmbeddingContent(toOpenTelemetryGenAIExport(events));
    expectNoEmbeddingContent(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }));
    expectNoEmbeddingContent(toOpenTelemetryGenAIExport(events, { eventDataAllowlist: new Set(["inputs", "vectors", "error"]) }));
    for (const captureContent of [true, false]) {
      const exported = toFutureAgiTraceRequest(events, { captureContent });
      expectNoEmbeddingContent(exported);
      const span = exported.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans))
        .find((item) => item.name === "embeddings text-embedding-3-small")!;
      expect(span).toBeDefined();
      const attributes = new Map(span.attributes.map(({ key, value }) => [key, value]));
      expect([{ stringValue: "EMBEDDING" }, { stringValue: "CHAIN" }]).toContainEqual(attributes.get("fi.span.kind"));
      expect(attributes.get("gen_ai.provider.name")).toEqual({ stringValue: "openai" });
      expect(attributes.get("gen_ai.request.model")).toEqual({ stringValue: "text-embedding-3-small" });
      expect(attributes.get("gen_ai.usage.input_tokens")).toEqual({ intValue: "7" });
      expect(attributes.get("omega.embeddings.input_count")).toEqual({ intValue: "2" });
      expect([...attributes.keys()].some((key) => key.startsWith("llm.") || key === "input.value" || key === "output.value")).toBe(false);
    }
  });

  it("CONTROL never exports inherited usage or model fields from embedding events", () => {
    const events = syntheticEvents({ inputCount: 1, embeddingStartedAt: at(1), embeddingEndedAt: at(3) });
    const exports = withPollution({ usage: { prompt_tokens: 99117 }, inputTokens: 99117, prompt_tokens: 99117,
      model: "polluted-model", requestModel: "polluted-model", providerName: "polluted-provider" }, () => ({
      otel: toOpenTelemetryGenAIExport(events, { eventDataAllowlist: "all" }),
      future: toFutureAgiTraceRequest(events, { captureContent: true })
    }));
    expect(exports.otel.spans.filter((span) => span.attributes["gen_ai.operation.name"] === "embeddings")).toHaveLength(1);
    for (const text of ["99117", "polluted-model", "polluted-provider"]) expect(JSON.stringify(exports)).not.toContain(text);
  });

  it("CONTROL ignores inherited response usage and factory model fields", async () => {
    let requestModel: unknown;
    const options = { dimensions: 3, timeoutMs: 0, fetch: async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as { model: string; input: string[] };
      requestModel = request.model;
      const response = jsonResponse({});
      Object.defineProperty(response, "json", { value: async () => Object.create({ usage: { prompt_tokens: 99117 }, model: "polluted-model" }, {
        data: { value: request.input.map((_, index) => ({ index, embedding: VECTOR })), enumerable: true }
      }) });
      return response;
    } };
    // Keep global pollution synchronous: no other runtime or test work observes it.
    const embedder = withPollution({ model: "polluted-model" }, () => createOpenAIEmbedder(options));
    const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
    expect(requestModel).toBe(OPENAI_EMBEDDING_DEFAULT_MODEL);
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).not.toHaveProperty("gen_ai.usage.input_tokens");
    expect(JSON.stringify(spans)).not.toContain("polluted-model");
  });

  it("keeps concurrent runs bound to their own embedding trace and run", async () => {
    const first = openaiFixture({ prompt_tokens: 11 });
    const second = openaiFixture({ prompt_tokens: 22 });
    const traces = await Promise.all([
      runEmbedding(() => first.embedder.embed(INPUTS[0]!)),
      runEmbedding(() => second.embedder.embed(INPUTS[1]!))
    ]);
    traces.forEach((trace, index) => {
      const root = toOpenTelemetryGenAIExport(trace.events).spans.find((span) => span.name === "invoke_agent embedder")!;
      const spans = embeddingSpans(trace.events);
      expect(spans).toHaveLength(1);
      expect(spans[0]).toMatchObject({ traceId: root.traceId, parentSpanId: root.spanId, attributes: {
        "omega.run.id": root.attributes["omega.run.id"], "gen_ai.usage.input_tokens": index === 0 ? 11 : 22
      } });
    });
  });

  it("exports both Bedrock Titan physical requests with their individual success and failure statuses", async () => {
    let requests = 0;
    const embedder = createBedrockEmbedder({ region: "us-east-1", apiKey: "fixture-bearer", dimensions: 3, maxBatch: 2, timeoutMs: 0,
      fetch: async (_url, init) => {
        requests += 1;
        const request = JSON.parse(String(init?.body)) as { inputText: string };
        return request.inputText === INPUTS[0] ? jsonResponse({ embedding: VECTOR }) : jsonResponse({ error: FAILURE }, 503);
      }
    });
    const trace = await runEmbedding(() => embedder.embedBatch(INPUTS));
    expect(requests).toBe(2);
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(2);
    expect(spans.map((span) => span.status.code).sort()).toEqual(["ERROR", "OK"]);
    for (const span of spans) expect(span.attributes).toMatchObject({
      "omega.embeddings.input_count": 1, "gen_ai.provider.name": "aws.bedrock",
      "gen_ai.request.model": "amazon.titan-embed-text-v2:0"
    });
    expectNoEmbeddingContent(toOpenTelemetryGenAIExport(trace.events, { eventDataAllowlist: "all" }));
  });

  it("records a slower Titan success before the run closes after a sibling request fails", async () => {
    const embedder = createBedrockEmbedder({ region: "us-east-1", apiKey: "fixture-bearer", dimensions: 3, maxBatch: 2, timeoutMs: 0,
      fetch: async (_url, init) => {
        const { inputText } = JSON.parse(String(init?.body)) as { inputText: string };
        if (inputText === INPUTS[0]) return jsonResponse({ error: FAILURE }, 503);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return jsonResponse({ embedding: VECTOR, inputTextTokenCount: 9 });
      }
    });
    const trace = await runEmbedding(() => embedder.embedBatch(INPUTS));
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(2);
    expect(spans.map((span) => span.status.code)).toEqual(["ERROR", "OK"]);
    expect(spans[1]!.attributes["gen_ai.usage.input_tokens"]).toBe(9);
    const root = toOpenTelemetryGenAIExport(trace.events).spans.find((span) => span.name === "invoke_agent embedder")!;
    expect(Date.parse(spans[1]!.endTime)).toBeLessThanOrEqual(Date.parse(root.endTime));
  });

  it("exports the failed watsonx attempt and successful retry separately without counting IAM exchanges", async () => {
    let requests = 0;
    let exchanges = 0;
    const embedder = createWatsonxEmbedder({ apiKey: "fixture-api-key", projectId: "fixture-project", dimensions: 3, timeoutMs: 0,
      model: "fixture-embedding", iamTokenUrl: "https://iam.invalid/token", baseUrl: "https://embedding.invalid",
      fetch: async (url) => {
        if (String(url) === "https://iam.invalid/token") {
          exchanges += 1;
          return jsonResponse({ access_token: "fixture-access", expires_in: 3600, expiration: Math.floor(Date.now() / 1000) + 3600 });
        }
        requests += 1;
        return requests === 1 ? jsonResponse({ error: FAILURE }, 401) : jsonResponse({ results: [{ embedding: VECTOR }] });
      }
    });
    const trace = await runEmbedding(() => embedder.embed(INPUTS[0]!));
    expect(requests).toBe(2);
    expect(exchanges).toBe(2);
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(2);
    expect(spans.map((span) => span.status.code)).toEqual(["ERROR", "OK"]);
    for (const span of spans) expect(span.attributes).toMatchObject({
      "omega.embeddings.input_count": 1, "gen_ai.provider.name": "ibm.watsonx.ai", "gen_ai.request.model": "fixture-embedding"
    });
    expectNoEmbeddingContent(toFutureAgiTraceRequest(trace.events, { captureContent: true }));
  });

  it("marks malformed Titan and watsonx responses as failed physical requests", async () => {
    const titan = createBedrockEmbedder({ region: "us-east-1", apiKey: "fixture-bearer", dimensions: 3, timeoutMs: 0,
      fetch: async () => jsonResponse({ embedding: [1] }) });
    const watsonx = createWatsonxEmbedder({ apiKey: "fixture-api-key", projectId: "fixture-project", dimensions: 3,
      timeoutMs: 0, model: "fixture-embedding", iamTokenUrl: "https://iam.invalid/token", baseUrl: "https://embedding.invalid",
      fetch: async (url) => String(url) === "https://iam.invalid/token"
        ? jsonResponse({ access_token: "fixture-access", expires_in: 3600, expiration: Math.floor(Date.now() / 1000) + 3600 })
        : jsonResponse({ results: [{ embedding: [1] }] }) });
    const trace = await runEmbedding(async () => { await titan.embed(INPUTS[0]!); await watsonx.embed(INPUTS[1]!); });
    const spans = embeddingSpans(trace.events);
    expect(spans).toHaveLength(2);
    expect(spans.map((span) => span.status.code)).toEqual(["ERROR", "ERROR"]);
    expect(spans.map((span) => span.attributes["error.type"])).toEqual(["embedding_error", "embedding_error"]);
  });
});
