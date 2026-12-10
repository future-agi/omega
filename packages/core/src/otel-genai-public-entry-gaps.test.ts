import { InMemoryMemoryStore } from "@omega/memory/stores";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, chatCompletionsModel, createOmega, tool } from "./framework.js";
import { createOpenAIEmbedder, OPENAI_EMBEDDING_DEFAULT_MODEL } from "./openai-embedder.js";
import { resolveOtelEgressFromEnv } from "./otel-egress.js";
import { toOtelSpans, type OtlpKeyValue } from "./otel-export.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { CompositeTraceSink, InMemoryTraceSink, toOpenTelemetryGenAIExport } from "./tracing.js";
import type { ModelProvider, TraceEvent, TraceSink } from "./types.js";

const INPUT = "PRIVATE-public-run-input";
const DOCUMENT = "PRIVATE-memory-document";
const VECTOR = [0.12591234567, 0.59123456789, 0.89123456789];
const USAGE = { inputTokens: 100, outputTokens: 25, totalTokens: 130,
  cacheReadInputTokens: 60, cacheWriteInputTokens: 20, reasoningTokens: 5 };
const DETAIL_KEYS = ["gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_write.input_tokens",
  "gen_ai.usage.reasoning.output_tokens", "gen_ai.usage.cache_creation.input_tokens"];
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const wireAttrs = (span: { attributes: readonly OtlpKeyValue[] }) =>
  Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));
function wireString(span: { attributes: readonly OtlpKeyValue[] }, key: string) {
  const value = wireAttrs(span)[key];
  return value && "stringValue" in value ? value.stringValue : undefined;
}

// These are always the unmodified events recorded by app.run, never synthesized span fixtures.
function exported(events: readonly TraceEvent[]) {
  return { genai: toOpenTelemetryGenAIExport(events), otlp: toOtelSpans(events) };
}
type Exported = ReturnType<typeof exported>;

function operation(result: Exported, name: string) {
  const canonical = result.genai.spans.filter(span => span.attributes["gen_ai.operation.name"] === name);
  const wire = result.otlp.filter(span => wireString(span, "gen_ai.operation.name") === name);
  expect(canonical, `GenAI ${name}`).toHaveLength(1);
  expect(wire, `OTLP ${name}`).toHaveLength(1);
  return { canonical: canonical[0]!, wire: wire[0]! };
}

function attributes(span: ReturnType<typeof operation>, expected: Record<string, string | number>) {
  expect(span.canonical.attributes).toMatchObject(expected);
  expect(wireAttrs(span.wire)).toMatchObject(Object.fromEntries(Object.entries(expected).map(([key, value]) =>
    [key, typeof value === "number" ? { intValue: String(value) } : { stringValue: value }])));
}

function absent(span: ReturnType<typeof operation>, keys: readonly string[]) {
  for (const key of keys) {
    expect(Object.hasOwn(span.canonical.attributes, key), `GenAI ${key}`).toBe(false);
    expect(Object.hasOwn(wireAttrs(span.wire), key), `OTLP ${key}`).toBe(false);
  }
}

function childOfRun(result: Exported, span: ReturnType<typeof operation>) {
  const root = operation(result, "invoke_agent");
  expect(span.canonical.parentSpanId).toBe(root.canonical.spanId);
  expect(span.canonical.traceId).toBe(root.canonical.traceId);
  expect(span.wire.parentSpanId).toBe(root.wire.spanId);
  expect(span.wire.traceId).toBe(root.wire.traceId);
}

async function runModel(model: ModelProvider, sink?: TraceSink) {
  const trace = new InMemoryTraceSink();
  const assistant = agent({ id: "public-agent", name: "Public assistant", model: model.id,
    instructions: "PRIVATE-instructions", memory: false });
  const app = createOmega({ providers: [model], agents: [assistant], defaultAgent: assistant.id,
    trace: sink ? new CompositeTraceSink([trace, sink]) : trace, streaming: "off", contextCapture: "off" });
  const output = await app.run(INPUT);
  expect(output.content).toBe("done");
  expect(trace.events.filter(event => event.kind === "run.started")).toHaveLength(1);
  expect(trace.events.filter(event => event.kind === "run.finished")).toHaveLength(1);
  return { trace, result: exported(trace.events) };
}

async function runTool(descriptions = true) {
  const trace = new InMemoryTraceSink();
  const execute = vi.fn(() => "PRIVATE-tool-result");
  const lookup = tool({ name: "lookup", description: descriptions ? "Look up the fixture." : "",
    inputSchema: { query: "string" }, execute });
  const model = scriptedModel({ id: "fixture", turns: [
    { toolCalls: [{ id: "call-public-1", name: "lookup", arguments: { query: "PRIVATE-tool-argument" } }] }, "done"
  ] });
  const assistant = agent({ id: "public-agent", name: "Public assistant", model: model.id,
    instructions: "PRIVATE-instructions", ...(descriptions ? { description: "Help with fixtures." } : {}),
    tools: [lookup], memory: false });
  const app = createOmega({ providers: [model], agents: [assistant], defaultAgent: assistant.id,
    trace, contextCapture: "off" });
  expect((await app.run(INPUT)).content).toBe("done");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(model.calls).toBe(2);
  return exported(trace.events);
}

async function runRecall(enabled = true) {
  const memory = new InMemoryMemoryStore({ embedder: { embed: () => [...VECTOR] }, lexical: false, selector: null });
  await memory.put({ scope: "session", sessionId: "public-session", agentId: "reader",
    content: DOCUMENT, tags: [], importance: 0.5 });
  const search = vi.spyOn(memory, "search");
  const trace = new InMemoryTraceSink();
  const model = scriptedModel({ id: "fixture", turns: ["done"] });
  const assistant = { id: "reader", name: "Reader", model: model.id, instructions: "Read memory.",
    memory: { enabled, scopes: ["session" as const], topK: 2,
      retrieval: { mode: "hybrid" as const, answerTimeSelection: false },
      writeUserMessages: false, writeAssistantMessages: false } };
  const app = createOmega({ providers: [model], agents: [assistant], defaultAgent: assistant.id,
    memory, trace, contextCapture: "off" });
  const output = await app.run(INPUT, { sessionId: "public-session" });
  expect(output.content).toBe("done");
  return { trace, output, search, result: exported(trace.events) };
}

function embeddingFixture() {
  const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] };
    return json({ data: input.map((_, index) => ({ index, embedding: VECTOR })), usage: { prompt_tokens: 7 } });
  });
  const embedder = createOpenAIEmbedder({ baseUrl: "https://embedding.invalid/v1", dimensions: 3,
    maxBatch: 1, timeoutMs: 0, fetch });
  return { embedder, fetch };
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected external network request"); }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("GenAI tracing gaps through public createOmega.run", () => {
  it("exports invoke_agent identity attributes from the public agent", async () => {
    const result = await runTool();
    const root = operation(result, "invoke_agent");
    expect(root.canonical.name).toBe("invoke_agent public-agent");
    expect(root.wire.name).toBe("invoke_agent public-agent");
    attributes(root, { "gen_ai.agent.id": "public-agent", "gen_ai.agent.name": "Public assistant",
      "gen_ai.agent.description": "Help with fixtures." });
    expect(root.canonical.parentSpanId).toBeUndefined();
    expect(root.wire.parentSpanId).toBeUndefined();
  });

  it("exports execute_tool name and call id from a public-run tool call", async () => {
    const result = await runTool();
    const span = operation(result, "execute_tool");
    expect(span.canonical.name).toBe("execute_tool lookup");
    expect(span.wire.name).toBe("execute_tool lookup");
    attributes(span, { "gen_ai.tool.name": "lookup", "gen_ai.tool.call.id": "call-public-1",
      "gen_ai.tool.type": "function", "gen_ai.tool.description": "Look up the fixture." });
    childOfRun(result, span);
  });

  it("CONTROL: omits absent agent and tool descriptions without exporting instructions or tool content", async () => {
    const result = await runTool(false);
    absent(operation(result, "invoke_agent"), ["gen_ai.agent.description"]);
    absent(operation(result, "execute_tool"), ["gen_ai.tool.description", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result"]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE-");
  });

  it("exports memory retrieval spans from public-run recall", async () => {
    const { result, trace, search, output } = await runRecall();
    expect(search).toHaveBeenCalledTimes(1);
    expect(output.memoriesRecalled).toHaveLength(1);
    const span = operation(result, "retrieval");
    attributes(span, { "gen_ai.data_source.id": "omega.memory.in-memory",
      "omega.retrieval.query_count": 1, "omega.retrieval.document_count": 1 });
    childOfRun(result, span);
    expect(span.canonical).toMatchObject({ name: "retrieval omega.memory.in-memory", kind: "INTERNAL", status: { code: "OK" } });
    expect(span.wire).toMatchObject({ name: "retrieval omega.memory.in-memory", kind: 1, status: { code: 1 } });
    const recall = trace.events.find(event => event.kind === "memory.recalled")!;
    expect(span.canonical.startTime).toBe(recall.data.recallStartedAt);
    expect(span.canonical.endTime).toBe(recall.data.recallEndedAt);
    expect(span.wire.startTimeUnixNano).toBe(String(BigInt(Date.parse(span.canonical.startTime)) * 1_000_000n));
    expect(span.wire.endTimeUnixNano).toBe(String(BigInt(Date.parse(span.canonical.endTime)) * 1_000_000n));
    for (const value of [INPUT, DOCUMENT, ...VECTOR.map(String)]) expect(JSON.stringify(result)).not.toContain(value);
  });

  it("CONTROL: memory-disabled public runs perform no retrieval", async () => {
    const { result, trace, search } = await runRecall(false);
    expect(search).not.toHaveBeenCalled();
    expect(trace.events.some(event => event.kind === "memory.recalled")).toBe(false);
    operation(result, "chat");
    expect(result.genai.spans.some(span => span.attributes["gen_ai.operation.name"] === "retrieval")).toBe(false);
    expect(result.otlp.some(span => wireString(span, "gen_ai.operation.name") === "retrieval")).toBe(false);
  });

  it("exports HTTP embedder embeddings spans for physical requests inside a public run", async () => {
    const { embedder, fetch } = embeddingFixture();
    const model = scriptedModel({ id: "fixture", turns: [async () => {
      await embedder.embedBatch(["PRIVATE-embedding-one", "PRIVATE-embedding-two"]);
      return "done";
    }] });
    const { result } = await runModel(model);
    expect(fetch).toHaveBeenCalledTimes(2);
    const canonical = result.genai.spans.filter(span => span.attributes["gen_ai.operation.name"] === "embeddings");
    const wire = result.otlp.filter(span => wireString(span, "gen_ai.operation.name") === "embeddings");
    expect(canonical).toHaveLength(2);
    expect(wire).toHaveLength(2);
    expect(new Set(canonical.map(span => span.spanId)).size).toBe(2);
    expect(new Set(wire.map(span => span.spanId)).size).toBe(2);
    for (const span of canonical) {
      const pair = { canonical: span, wire: wire.find(item => item.spanId === span.spanId)! };
      expect(pair.wire).toBeDefined();
      attributes(pair, { "gen_ai.provider.name": "openai", "gen_ai.request.model": OPENAI_EMBEDDING_DEFAULT_MODEL,
        "gen_ai.usage.input_tokens": 7, "omega.embeddings.input_count": 1 });
      childOfRun(result, pair);
      expect(span).toMatchObject({ name: `embeddings ${OPENAI_EMBEDDING_DEFAULT_MODEL}`, kind: "CLIENT", status: { code: "OK" } });
      expect(pair.wire).toMatchObject({ name: span.name, kind: 3, status: { code: 1 } });
    }
    for (const value of ["PRIVATE-embedding-", ...VECTOR.map(String)]) expect(JSON.stringify(result)).not.toContain(value);
  });

  it("CONTROL: HTTP embedding cache hits, duplicates and empty inputs do not create extra spans", async () => {
    const { embedder, fetch } = embeddingFixture();
    const { result } = await runModel(scriptedModel({ id: "fixture", turns: [async () => {
      await embedder.embedBatch(["PRIVATE-embedding-one", "PRIVATE-embedding-one", "   "]);
      await embedder.embed("PRIVATE-embedding-one");
      return "done";
    }] }));
    expect(fetch).toHaveBeenCalledTimes(1);
    attributes(operation(result, "embeddings"), { "omega.embeddings.input_count": 1 });
  });

  it("exports detailed cache and reasoning usage from a public model response", async () => {
    const { result } = await runModel(scriptedModel({ id: "fixture", turns: [{ content: "done", usage: USAGE }] }));
    const chat = operation(result, "chat");
    attributes(chat, { "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 30,
      "gen_ai.usage.total_tokens": 130, "gen_ai.usage.cache_read.input_tokens": 60,
      "gen_ai.usage.cache_write.input_tokens": 20, "gen_ai.usage.reasoning.output_tokens": 5 });
    absent(chat, ["gen_ai.usage.cache_creation.input_tokens"]);
    absent(operation(result, "invoke_agent"), DETAIL_KEYS);
  });

  it("CONTROL: absent usage details are not fabricated and visible output counts stay unchanged", async () => {
    const { result } = await runModel(scriptedModel({ id: "fixture", turns: [{ content: "done",
      usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } }] }));
    const chat = operation(result, "chat");
    absent(chat, DETAIL_KEYS);
    attributes(chat, { "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 25, "gen_ai.usage.total_tokens": 125 });
  });

  it("exports server.address and server.port from a public HTTP model request", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL) => json({ id: "reply", model: "fixture",
      choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }] }));
    const { result, trace } = await runModel(chatCompletionsModel({ id: "fixture", model: "fixture",
      baseUrl: "https://model.example.test:8443/v1", fetch }));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]![0])).toBe("https://model.example.test:8443/v1/chat/completions");
    expect(trace.events.find(event => event.kind === "model.requested")?.data)
      .toMatchObject({ serverAddress: "model.example.test", serverPort: 8443 });
    attributes(operation(result, "chat"), { "server.address": "model.example.test", "server.port": 8443 });
    absent(operation(result, "invoke_agent"), ["server.address", "server.port"]);
    expect(JSON.stringify(result)).not.toContain("https://model.example.test:8443/v1");
  });

  it("CONTROL: in-process public model runs have no server endpoint attributes", async () => {
    const { result } = await runModel(scriptedModel({ id: "fixture", turns: ["done"] }));
    absent(operation(result, "chat"), ["server.address", "server.port"]);
    absent(operation(result, "invoke_agent"), ["server.address", "server.port"]);
  });

  it("exports GenAI client duration and token usage metrics from a public run", async () => {
    const { result, metrics } = await runMetrics(true);
    const duration = metrics.find(metric => metric.name === "gen_ai.client.operation.duration")!;
    const tokens = metrics.find(metric => metric.name === "gen_ai.client.token.usage")!;
    expect(duration).toMatchObject({ unit: "s", histogram: { aggregationTemporality: 2 } });
    expect(duration.histogram.dataPoints).toHaveLength(1);
    expect(duration.histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1.28 });
    expect(tokens).toMatchObject({ unit: "{token}", histogram: { aggregationTemporality: 2 } });
    expect(tokens.histogram.dataPoints).toHaveLength(2);
    for (const [type, sum] of [["input", 100], ["output", 30]] as const) {
      const point = tokens.histogram.dataPoints.find(point => wireString(point, "gen_ai.token.type") === type)!;
      expect(point).toMatchObject({ count: "1", sum });
      expect(wireAttrs(point)).toMatchObject({ "gen_ai.operation.name": { stringValue: "chat" },
        "gen_ai.provider.name": { stringValue: "fixture" }, "gen_ai.request.model": { stringValue: "fixture" } });
      expect(point.bucketCounts.map(Number).reduce((a, b) => a + b, 0)).toBe(1);
    }
    const chat = operation(result, "chat");
    attributes(chat, { "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 30 });
    expect(Date.parse(chat.canonical.endTime) - Date.parse(chat.canonical.startTime)).toBe(1280);
    expect(BigInt(chat.wire.endTimeUnixNano) - BigInt(chat.wire.startTimeUnixNano)).toBe(1_280_000_000n);
    expect(JSON.stringify(metrics)).not.toContain("PRIVATE-");
  });

  it("CONTROL: public-run metrics stay off without the explicit OTLP metrics exporter", async () => {
    const { result, metrics } = await runMetrics(false);
    expect(metrics).toEqual([]);
    attributes(operation(result, "chat"), { "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 30 });
  });

});

type MetricPoint = { attributes: OtlpKeyValue[]; count: string; sum: number; bucketCounts: string[] };
type Metric = { name: string; unit: string; histogram: { aggregationTemporality: number; dataPoints: MetricPoint[] } };
type MetricPayload = { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Metric[] }> }> };

async function runMetrics(enabled: boolean) {
  // Only Date is faked. Runtime events and both exporters observe the same deterministic elapsed time.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  const posts: Array<{ url: string; body: unknown }> = [];
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    posts.push({ url: String(url), body: JSON.parse(String(init?.body)) as unknown });
    return json({});
  });
  vi.stubGlobal("fetch", fetch); // Metrics capture global fetch; trace transport also uses this stub.
  const sink = resolveOtelEgressFromEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.invalid",
    OTEL_METRICS_EXPORTER: enabled ? "otlp" : "none", OTEL_METRIC_EXPORT_INTERVAL: "60000" },
  { fetch, flushOnExit: false, flushIntervalMs: 60_000 })!;
  try {
    const run = await runModel(scriptedModel({ id: "fixture", turns: [() => {
      vi.setSystemTime(Date.now() + 1280);
      return { content: "done", usage: USAGE };
    }] }), sink);
    await sink.flush();
    expect(posts.some(post => post.url === "http://collector.invalid/v1/traces")).toBe(true);
    const metricPosts = posts.filter(post => post.url === "http://collector.invalid/v1/metrics");
    expect(metricPosts).toHaveLength(enabled ? 1 : 0);
    const metrics = metricPosts.flatMap(post => (post.body as MetricPayload).resourceMetrics
      .flatMap(resource => resource.scopeMetrics.flatMap(scope => scope.metrics)));
    return { ...run, metrics };
  } finally {
    sink.close();
    await sink.flush();
  }
}
