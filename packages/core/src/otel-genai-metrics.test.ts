import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDefaultTraceEgress, resolveDefaultTraceSinkDetail } from "./default-trace-sink.js";
import { toOpenTelemetryGenAISpans } from "./otel-genai-spans.js";
import type { JsonObject, TraceEvent } from "./types.js";

const TOKENS = "gen_ai.client.token.usage";
const DURATION = "gen_ai.client.operation.duration";
const INFERENCE_DURATION = "gen_ai.client.inference.duration";
const EMBEDDINGS_DURATION = "gen_ai.client.embeddings.duration";
const INPUT_TOKENS = "gen_ai.client.inference.operation.input_tokens";
const OUTPUT_TOKENS = "gen_ai.client.inference.operation.output_tokens";
const FIRST_CHUNK = "gen_ai.client.inference.time_to_first_chunk";
const TOOL_DURATION = "gen_ai.execute_tool.duration";
const AGENT_DURATION = "gen_ai.invoke_agent.duration";
const RETRIEVAL_DURATION = "gen_ai.retrieval.duration";
const EMBEDDING_INPUT_TOKENS = "gen_ai.client.embeddings.operation.input_tokens";
const INFERENCE_CALLS = "gen_ai.invoke_agent.inference_calls";
const TOOL_CALLS = "gen_ai.invoke_agent.tool_calls";
const CALL_BOUNDS = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024];
const COUNTERS = ["input_tokens", "output_tokens", "cache_read.input_tokens", "cache_write.input_tokens", "reasoning.output_tokens"]
  .map(suffix => `gen_ai.client.inference.usage.${suffix}`);
const NEW_METRICS = [...COUNTERS, EMBEDDING_INPUT_TOKENS, INFERENCE_CALLS, TOOL_CALLS];
const AGENT_METRICS = [TOOL_DURATION, AGENT_DURATION, RETRIEVAL_DURATION, INFERENCE_CALLS, TOOL_CALLS];
const AGENT_BOUNDS = [0.1, 0.2, 0.4, 0.8, 1.6, 3.2, 6.4, 12.8, 25.6, 51.2, 102.4, 204.8, 409.6, 900, 1800, 3600, 7200, 14400, 43200, 86400];
const LATEST = { OTEL_SEMCONV_STABILITY_OPT_IN: "gen_ai_latest_experimental" };
const EMBEDDING_ATTRS = { "gen_ai.operation.name": "embeddings", "gen_ai.provider.name": "fixture-provider",
  "gen_ai.request.model": "@fixture/embedding-model" };
const TOKEN_BOUNDS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864];
const DURATION_BOUNDS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];
const ENV = { OTEL_METRICS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.invalid", OTEL_METRIC_EXPORT_INTERVAL: "50" };
const CALL_ATTRS = { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "fixture-provider",
  "gen_ai.request.model": "requested-model", "gen_ai.response.model": "answered-model" };
type Point = { attributes: Array<{ key: string; value: { stringValue: string } }>; count: string; sum: number;
  bucketCounts: string[]; explicitBounds: number[]; startTimeUnixNano: string; timeUnixNano: string };
type SumPoint = Pick<Point, "attributes" | "startTimeUnixNano" | "timeUnixNano"> & { asInt: string };
type Metric = { name: string; unit: string; histogram: { aggregationTemporality: number; dataPoints: Point[] };
  sum?: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: SumPoint[] } };
type Payload = { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Metric[] }> }> };
type Resolution = ReturnType<typeof resolveDefaultTraceSinkDetail>;
const posts: Array<{ url: string; init: RequestInit; body: unknown }> = [];
let sequence = 0;

beforeEach(() => {
  posts.length = 0;
  sequence = 0;
  vi.stubEnv("OMEGA_TRACE_EXPORT_MODE", undefined);
  // Keep setImmediate real: the trace transport deliberately defers encoding with it.
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", vi.fn(async (url: unknown, init: RequestInit) => {
    posts.push({ url: String(url), init, body: JSON.parse(String(init.body)) as unknown });
    return new Response(null, { status: 200 });
  }));
});
afterEach(async () => {
  await closeDefaultTraceEgress();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
function event(kind: TraceEvent["kind"] | "model.failed", ms: number, data: JsonObject = {}): TraceEvent {
  return { id: `private-event-${sequence++}`, kind: kind as TraceEvent["kind"], timestamp: new Date(1_700_000_000_000 + ms).toISOString(),
    runId: "private-run", traceId: "private-trace", data: { turn: 0, ...data } };
}
function request(ms = 0, data: JsonObject = {}) { return event("model.requested", ms, { requestModel: "requested-model", ...data }); }
function response(ms = 1000, data: JsonObject = {}) {
  return event("model.responded", ms, { providerName: "fixture-provider", responseModel: "answered-model",
    usage: { inputTokens: 16, outputTokens: 4 }, ...data });
}
function embedding(data: JsonObject = {}) {
  return event("model.embedded", 20_000, { providerName: "fixture-provider", requestModel: "@fixture/embedding-model",
    embeddingStartedAt: new Date(1_700_000_000_000).toISOString(),
    embeddingEndedAt: new Date(1_700_000_000_640).toISOString(), inputTokens: 123, inputCount: 2, failed: false, ...data });
}
function recall(data: JsonObject = {}) {
  return event("memory.recalled", 1000, { queryCount: 1, storeId: "fixture-memory",
    recallStartedAt: new Date(1_700_000_000_800).toISOString(),
    recallEndedAt: new Date(1_700_000_000_960).toISOString(), ...data });
}
function agentEvents(): TraceEvent[] {
  return [event("run.started", 0, { agentName: "Fixture assistant", agentId: "private-agent", input: "private input" }),
    event("tool.started", 100, { name: "lookup", callId: "private-call", arguments: { query: "private argument" },
      annotations: { provenance: { kind: "mcp" } } }),
    event("tool.finished", 740, { name: "lookup", callId: "private-call", ok: true, result: "private result" }),
    recall({ query: "private query", memoryIds: ["private-memory"], content: "private document" }),
    event("run.finished", 1600, { output: "private output" })];
}
function begin(overrides: Record<string, string | undefined> = {}) {
  const resolution = resolveDefaultTraceSinkDetail({ ...ENV, ...overrides });
  expect(resolution.egress).toBeDefined();
  return resolution;
}
async function record(resolution: Resolution, ...events: TraceEvent[]) {
  for (const item of events) await resolution.sink.record(item);
}
function metricPosts() { return posts.filter(post => Object.hasOwn(post.body as object, "resourceMetrics")); }
function metrics(post = metricPosts().at(-1)) {
  expect(post).toBeDefined();
  return (post!.body as Payload).resourceMetrics.flatMap(resource => resource.scopeMetrics.flatMap(scope => scope.metrics));
}
function metric(name: string, post?: ReturnType<typeof metricPosts>[number]) {
  const found = metrics(post).find(item => item.name === name);
  expect(found, name).toBeDefined();
  return found!;
}
function attrs(point: Pick<Point, "attributes">) { return Object.fromEntries(point.attributes.map(({ key, value }) => [key, value.stringValue])); }
function tokenPoint(type: string) {
  const point = metric(TOKENS).histogram.dataPoints.find(item => attrs(item)["gen_ai.token.type"] === type);
  expect(point).toBeDefined();
  return point!;
}

describe("Latest GenAI token counters and agent call counts", () => {
  it("CONTROL: emits no token counters or agent call counts without latest-semconv opt-in", async () => {
    const resolution = begin();
    await record(resolution, event("run.started", 0, { agentName: "Fixture assistant" }), request(),
      response(1000, { usage: { inputTokens: 16, outputTokens: 5, reasoningTokens: 8,
        cacheReadInputTokens: 4, cacheWriteInputTokens: 2 } }), ...agentEvents().slice(1), embedding());
    await resolution.egress!.flush();
    expect(metrics().map(item => item.name).sort()).toEqual([TOKENS, DURATION].sort());
    expect(metrics().some(item => NEW_METRICS.includes(item.name))).toBe(false);
  });

  it("exports opted-in cumulative token sums and per-run call histograms across two exports", async () => {
    const resolution = begin({ ...LATEST, OTEL_TRACES_SAMPLER: "parentbased_always_on" });
    for (const run of [0, 1]) {
      const events = [event("run.started", 0, { agentName: "Fixture assistant", input: "private input" }), request(),
        response(1000, { usage: { inputTokens: 16, outputTokens: 5, reasoningTokens: 8,
          cacheReadInputTokens: 4, cacheWriteInputTokens: 2 }, content: "private answer" }),
        event("tool.started", 1200, { name: "lookup", callId: "private-call" }),
        event("tool.finished", 1500, { name: "lookup", callId: "private-call", ok: true }),
        request(2000, { turn: 1 }), response(3000, { turn: 1, usage: { inputTokens: 3, outputTokens: 2 } }),
        embedding(), event("run.finished", 21000, { usage: { inputTokens: 999, outputTokens: 999 } })]
        .map(item => ({ ...item, runId: `private-run-${run}` }));
      await record(resolution, ...events, ...events);
      await resolution.egress!.flush();
      vi.setSystemTime(Date.now() + 1000);
    }
    expect(metricPosts()).toHaveLength(2);
    for (const [index, name] of COUNTERS.entries()) {
      const first = metric(name, metricPosts()[0]), last = metric(name);
      const before = first.sum!.dataPoints[0]!, after = last.sum!.dataPoints[0]!;
      expect(first).toMatchObject({ unit: "{token}", sum: { aggregationTemporality: 2, isMonotonic: true } });
      expect(last).toMatchObject({ unit: "{token}", sum: { aggregationTemporality: 2, isMonotonic: true } });
      expect(first).not.toHaveProperty("histogram");
      expect(last).not.toHaveProperty("histogram");
      expect(first.sum!.dataPoints).toHaveLength(1);
      expect(last.sum!.dataPoints).toHaveLength(1);
      expect(before.asInt).toBe(String([19, 15, 4, 2, 8][index]));
      expect(after.asInt).toBe(String(Number(before.asInt) * 2));
      expect(attrs(after)).toEqual({ ...CALL_ATTRS, "gen_ai.token.modality": "unknown" });
      expect(after.startTimeUnixNano).toBe(before.startTimeUnixNano);
      expect(BigInt(after.timeUnixNano)).toBeGreaterThan(BigInt(before.timeUnixNano));
      expect(before.startTimeUnixNano).toMatch(/^\d+$/);
      expect(before).not.toHaveProperty("count");
      expect(before).not.toHaveProperty("bucketCounts");
    }
    for (const [name, unit, value, bounds, bucket, attributes] of [
      [EMBEDDING_INPUT_TOKENS, "{token}", 123, TOKEN_BOUNDS, 4, EMBEDDING_ATTRS],
      [INFERENCE_CALLS, "{inference_call}", 2, CALL_BOUNDS, 2,
        { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "Fixture assistant" }],
      [TOOL_CALLS, "{tool_call}", 1, CALL_BOUNDS, 1,
        { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "Fixture assistant" }]
    ] as const) {
      const first = metric(name, metricPosts()[0]), last = metric(name);
      expect(first).toMatchObject({ unit, histogram: { aggregationTemporality: 2 } });
      expect(first.histogram.dataPoints).toHaveLength(1);
      const before = first.histogram.dataPoints[0]!;
      expect(before).toMatchObject({ count: "1", sum: value, explicitBounds: bounds });
      expect(before.bucketCounts).toEqual(Array.from({ length: bounds.length + 1 }, (_, i) => i === bucket ? "1" : "0"));
      expect(attrs(before)).toEqual(attributes);
      expect(last.histogram.dataPoints).toHaveLength(1);
      expect(last.histogram.dataPoints[0]).toMatchObject({ count: "2", sum: value * 2,
        startTimeUnixNano: before.startTimeUnixNano, bucketCounts: before.bucketCounts.map(n => String(Number(n) * 2)) });
    }
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("private");
  });

  it.each(["model.failed", "model.stream.failed"] as const)("records known token contributions from %s exactly once", async kind => {
    const resolution = begin({ ...LATEST, OTEL_TRACES_SAMPLER: "always_off" });
    const failed = event(kind, 500, { providerName: "fixture-provider", errorClass: "FixtureError", error: "private failure",
      usage: { inputTokens: 16, outputTokens: 5, reasoningTokens: 8, cacheReadInputTokens: 4, cacheWriteInputTokens: 2 } });
    await record(resolution, event("run.started", 0), request(), failed, failed,
      event("run.failed", 600, { usage: { inputTokens: 999, outputTokens: 999 } }));
    await resolution.egress!.flush();
    for (const [index, name] of COUNTERS.entries()) {
      const item = metric(name);
      expect(item.sum!.dataPoints).toHaveLength(1);
      expect(item.sum!.dataPoints[0]!.asInt).toBe(String([16, 13, 4, 2, 8][index]));
      expect(attrs(item.sum!.dataPoints[0]!)).toEqual({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": "fixture-provider",
        "gen_ai.request.model": "requested-model", "gen_ai.token.modality": "unknown", "error.type": "FixtureError" });
    }
    expect(metric(INFERENCE_CALLS).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1 });
    expect(metric(TOOL_CALLS).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0 });
    expect(posts.every(post => post.url.endsWith("/v1/metrics"))).toBe(true);
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("private");
  });

  it("counts logical requests once, excludes retracted attempts and isolates agent runs", async () => {
    const resolution = begin(LATEST);
    const other = (item: TraceEvent) => ({ ...item, traceId: "other-trace" });
    const started = request(), tool = event("tool.started", 100, { name: "lookup", callId: "private-call" });
    const terminal = event("run.failed", 3000, { usage: { inputTokens: 999, outputTokens: 999 } });
    await record(resolution, event("run.started", 0, { agentName: "First" }),
      other(event("run.started", 0, { agentName: "Second" })), started, { ...started }, other(request()),
      event("model.stream.failed", 50, { usage: { inputTokens: 999, outputTokens: 999 } }),
      event("model.stream.retracted", 60), tool, { ...tool },
      event("tool.finished", 500, { name: "lookup", callId: "private-call" }), response(), other(response()),
      request(2000, { turn: 1 }), other(event("run.cancelled", 2500)), terminal, { ...terminal, id: "duplicate-terminal" });
    await resolution.egress!.flush();
    for (const [name, values] of [[INFERENCE_CALLS, [2, 1]], [TOOL_CALLS, [1, 0]]] as const) {
      const points = metric(name).histogram.dataPoints;
      expect(points).toHaveLength(2);
      for (const [index, agent] of ["First", "Second"].entries()) {
        expect(points.find(point => attrs(point)["gen_ai.agent.name"] === agent)).toMatchObject({ count: "1", sum: values[index] });
      }
    }
    // A retracted attempt's answer is withdrawn, but its reported tokens were consumed: the counters keep them (once).
    const total = (name: string) => metric(name).sum!.dataPoints.reduce((sum, point) => sum + Number(point.asInt), 0);
    expect(total(COUNTERS[0]!)).toBe(32 + 999);
    expect(total(COUNTERS[1]!)).toBe(8 + 999);
  });

  it("CONTROL: an inherited counter flag never turns a histogram into a counter", async () => {
    Object.defineProperty(Object.prototype, "counter", { value: true, configurable: true, writable: true, enumerable: false });
    try {
      const resolution = begin({});
      await record(resolution, request(), response());
      await resolution.egress!.flush();
      const duration = metric("gen_ai.client.operation.duration");
      expect(duration.histogram).toBeDefined();
      expect(Object.hasOwn(duration, "sum")).toBe(false);
    } finally { delete (Object.prototype as { counter?: unknown }).counter; }
  });

  it("omits zero, absent and invalid counter contributions without suppressing later positive usage", async () => {
    const resolution = begin(LATEST);
    const keys = ["inputTokens", "outputTokens", "reasoningTokens", "cacheReadInputTokens", "cacheWriteInputTokens"];
    const usages = [null, {}, ...[0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", true]
      .map(value => Object.fromEntries(keys.map(key => [key, value])))];
    for (const [turn, usage] of usages.entries()) {
      await record(resolution, request(0, { turn }), response(1000, { turn, usage }), embedding({ inputTokens: null }));
    }
    await resolution.egress!.flush();
    expect(metrics().some(item => [...COUNTERS, EMBEDDING_INPUT_TOKENS].includes(item.name))).toBe(false);
    await record(resolution, request(2000), response(3000, { usage: { inputTokens: 1, outputTokens: 0,
      reasoningTokens: 1, cacheReadInputTokens: 1, cacheWriteInputTokens: 1 } }));
    await resolution.egress!.flush();
    for (const name of COUNTERS) {
      expect(metric(name).sum!.dataPoints).toHaveLength(1);
      expect(metric(name).sum!.dataPoints[0]!.asInt).toBe("1");
    }
  });

  it("records independent known cache and reasoning contributions without inventing token totals", async () => {
    const resolution = begin(LATEST);
    await record(resolution, request(), response(1000, { usage: { cacheReadInputTokens: 4, cacheWriteInputTokens: 2, reasoningTokens: 8 } }));
    await resolution.egress!.flush();
    expect(metrics().some(item => [COUNTERS[0], COUNTERS[1]].includes(item.name))).toBe(false);
    for (const [index, value] of [4, 2, 8].entries()) {
      expect(metric(COUNTERS[index + 2]!).sum!.dataPoints[0]!.asInt).toBe(String(value));
    }
  });

  it("records known embedding input tokens independently of timing and includes reported zero", async () => {
    const resolution = begin(LATEST);
    const observed = embedding({ inputTokens: 9, embeddingStartedAt: null, embeddingEndedAt: null });
    await record(resolution, observed, observed, embedding({ inputTokens: 0 }),
      ...[null, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "9"].map(inputTokens => embedding({ inputTokens })));
    await resolution.egress!.flush();
    const point = metric(EMBEDDING_INPUT_TOKENS).histogram.dataPoints[0]!;
    expect(metric(EMBEDDING_INPUT_TOKENS).histogram.dataPoints).toHaveLength(1);
    expect(point).toMatchObject({ count: "2", sum: 9, explicitBounds: TOKEN_BOUNDS });
    expect(point.bucketCounts).toEqual(TOKEN_BOUNDS.map((_, i) => i === 0 || i === 2 ? "1" : "0").concat("0"));
    expect(attrs(point)).toEqual(EMBEDDING_ATTRS);
    expect(metrics().some(item => COUNTERS.includes(item.name))).toBe(false);
  });

  it("ignores inherited counter usage, embedding counts and agent metadata without invoking getters", async () => {
    const resolution = begin({ ...LATEST, OTEL_TRACES_SAMPLER: "always_off" });
    let getterReads = 0;
    const inherited = (own: JsonObject = {}) => Object.create(Object.defineProperties({},
      Object.fromEntries(Object.entries({ inputTokens: 999, outputTokens: 999, reasoningTokens: 999,
        cacheReadInputTokens: 999, cacheWriteInputTokens: 999, usage: { inputTokens: 999 }, turn: 99,
        agentName: "inherited-agent", requestModel: "inherited-model", providerName: "inherited-provider", responseModel: "inherited-model" })
        .map(([key, value]) => [key, { configurable: true, get() { getterReads++; return value; } }]))),
      Object.fromEntries(Object.entries(own).map(([key, value]) => [key, { value, enumerable: true }]))) as JsonObject;
    const ownUsage: JsonObject = { inputTokens: 16, outputTokens: 5, reasoningTokens: 8, cacheReadInputTokens: 4, cacheWriteInputTokens: 2 };
    await record(resolution, { ...event("run.started", 0), data: inherited() },
      { ...request(), data: inherited() }, { ...response(), data: inherited() },
      { ...request(2000), data: inherited() }, { ...response(3000), data: { usage: inherited() } },
      { ...embedding(), data: inherited() },
      { ...request(4000), data: inherited() }, { ...response(5000), data: inherited({ usage: inherited(ownUsage) }) },
      { ...embedding(), data: inherited({ inputTokens: 9 }) }, event("run.finished", 21000));
    await resolution.egress!.flush();
    expect(getterReads).toBe(0);
    for (const [index, name] of COUNTERS.entries()) {
      expect(metric(name).sum!.dataPoints).toHaveLength(1);
      expect(metric(name).sum!.dataPoints[0]!.asInt).toBe(String([16, 13, 4, 2, 8][index]));
      expect(attrs(metric(name).sum!.dataPoints[0]!)).toEqual({ "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": "omega", "gen_ai.token.modality": "unknown" });
    }
    expect(metric(EMBEDDING_INPUT_TOKENS).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 9 });
    expect(metric(INFERENCE_CALLS).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 3 });
    expect(attrs(metric(INFERENCE_CALLS).histogram.dataPoints[0]!)).toEqual({ "gen_ai.operation.name": "invoke_agent" });
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("inherited");
  });
});

describe("GenAI agent metrics through the default core trace sink", () => {
  it("CONTROL: emits no agent-side histograms without the exact latest-semconv opt-in", async () => {
    for (const value of [undefined, "", "gen_ai_latest_experimental_suffix", "GEN_AI_LATEST_EXPERIMENTAL"]) {
      const resolution = begin({ OTEL_SEMCONV_STABILITY_OPT_IN: value });
      await record(resolution, ...agentEvents(), request(), response());
      await resolution.egress!.flush();
      expect(metrics().map(item => item.name).sort()).toEqual([TOKENS, DURATION].sort());
    }
  });

  it("exports opted-in agent, tool and retrieval histograms with span-equivalent durations and no content", async () => {
    const resolution = begin({ OTEL_SEMCONV_STABILITY_OPT_IN: "http, gen_ai_latest_experimental ,gen_ai_latest_experimental" });
    const events = agentEvents();
    await record(resolution, ...events);
    await resolution.egress!.flush();
    expect(metrics().map(item => item.name).sort()).toEqual([...AGENT_METRICS].sort());
    const spans = toOpenTelemetryGenAISpans(events);
    for (const [name, operation, sum, bounds, bucket, attributes] of [
      [TOOL_DURATION, "execute_tool", 0.64, DURATION_BOUNDS, 6,
        { "gen_ai.tool.name": "lookup", "gen_ai.tool.type": "extension", "gen_ai.agent.name": "Fixture assistant" }],
      [AGENT_DURATION, "invoke_agent", 1.6, AGENT_BOUNDS, 4,
        { "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "Fixture assistant" }],
      [RETRIEVAL_DURATION, "retrieval", 0.16, DURATION_BOUNDS, 4,
        { "gen_ai.operation.name": "retrieval", "gen_ai.data_source.id": "fixture-memory" }]
    ] as const) {
      const item = metric(name);
      expect(item).toMatchObject({ unit: "s", histogram: { aggregationTemporality: 2 } });
      expect(item.histogram.dataPoints).toHaveLength(1);
      const point = item.histogram.dataPoints[0]!;
      expect(point).toMatchObject({ count: "1", sum, explicitBounds: bounds });
      expect(point.bucketCounts).toEqual(Array.from({ length: bounds.length + 1 }, (_, index) => index === bucket ? "1" : "0"));
      expect(attrs(point)).toEqual(attributes);
      const span = spans.find(candidate => candidate.attributes["gen_ai.operation.name"] === operation)!;
      expect(point.sum).toBe((Date.parse(span.endTime) - Date.parse(span.startTime)) / 1000);
    }
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("private");
  });

  it("records bounded error types for failed tools, agent runs and measured recalls", async () => {
    const resolution = begin(LATEST);
    await record(resolution, event("run.started", 0, { agentName: "Fixture assistant" }),
      event("tool.started", 100, { name: "lookup", callId: "private-call" }),
      event("tool.finished", 740, { name: "lookup", callId: "private-call", ok: false,
        errorCode: "LookupError", error: "private tool failure" }),
      recall({ recallError: "private recall failure" }),
      event("run.failed", 1600, { errorClass: "AgentError", error: "private agent failure" }));
    await resolution.egress!.flush();
    for (const [name, error, sum] of [[TOOL_DURATION, "LookupError", 0.64], [AGENT_DURATION, "AgentError", 1.6],
      [RETRIEVAL_DURATION, "retrieval_error", 0.16]] as const) {
      expect(metric(name).histogram.dataPoints).toHaveLength(1);
      expect(metric(name).histogram.dataPoints[0]).toMatchObject({ count: "1", sum });
      expect(attrs(metric(name).histogram.dataPoints[0]!)["error.type"]).toBe(error);
    }
    expect(attrs(metric(TOOL_DURATION).histogram.dataPoints[0]!)["gen_ai.tool.type"]).toBe("function");
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("private");
  });

  it("pairs parallel tools by call id and historical tools by name without crossing runs or traces", async () => {
    const resolution = begin(LATEST);
    await record(resolution,
      event("tool.started", 0, { name: "lookup", callId: "private-a" }),
      event("tool.started", 100, { name: "lookup", callId: "private-b" }),
      { ...event("tool.finished", 120, { name: "lookup", callId: "private-a" }), runId: "other-run" },
      { ...event("tool.finished", 130, { name: "lookup", callId: "private-a" }), traceId: "other-trace" },
      event("tool.finished", 140, { name: "lookup", callId: "private-unmatched" }),
      event("tool.finished", 300, { name: "lookup", callId: "private-b", ok: false }),
      event("tool.finished", 800, { name: "lookup", callId: "private-a", ok: true }),
      event("tool.started", 1000, { name: "legacy" }),
      event("tool.finished", 1500, { name: "legacy", callId: "private-legacy", annotations: { provenance: { kind: "openapi" } } }));
    await resolution.egress!.flush();
    const points = metric(TOOL_DURATION).histogram.dataPoints;
    expect(points).toHaveLength(3);
    expect(points.find(point => attrs(point)["error.type"])).toMatchObject({ count: "1", sum: 0.2 });
    expect(points.find(point => attrs(point)["gen_ai.tool.name"] === "lookup" && !attrs(point)["error.type"]))
      .toMatchObject({ count: "1", sum: 0.8 });
    const legacy = points.find(point => attrs(point)["gen_ai.tool.name"] === "legacy")!;
    expect(legacy).toMatchObject({ count: "1", sum: 0.5 });
    expect(attrs(legacy)).toEqual({ "gen_ai.tool.name": "legacy", "gen_ai.tool.type": "extension" });
  });

  it("ends cancelled agent runs and abandoned tools at the terminal span timestamp only once", async () => {
    const resolution = begin(LATEST);
    const events = [event("run.started", 0), event("tool.started", 100, { name: "lookup" }), event("run.cancelled", 600)];
    await record(resolution, ...events, events[2]!, { ...events[2]!, id: "duplicate-terminal" });
    await resolution.egress!.flush();
    const spans = toOpenTelemetryGenAISpans(events);
    for (const [name, operation, attributes] of [
      [TOOL_DURATION, "execute_tool", { "gen_ai.tool.name": "lookup", "gen_ai.tool.type": "function", "error.type": "tool_error" }],
      [AGENT_DURATION, "invoke_agent", { "gen_ai.operation.name": "invoke_agent" }]
    ] as const) {
      const point = metric(name).histogram.dataPoints[0]!;
      const span = spans.find(candidate => candidate.attributes["gen_ai.operation.name"] === operation)!;
      expect(point).toMatchObject({ count: "1", sum: (Date.parse(span.endTime) - Date.parse(span.startTime)) / 1000 });
      expect(attrs(point)).toEqual(attributes);
    }
  });

  it("ignores inherited agent metric metadata, pairing fields and recall measurements without invoking getters", async () => {
    const resolution = begin({ ...LATEST, OTEL_TRACES_SAMPLER: "always_off" });
    let getterReads = 0;
    const prototype = Object.fromEntries(Object.entries({ agentName: "inherited-agent", name: "inherited-tool", callId: "inherited-call",
      annotations: { provenance: { kind: "mcp" } }, queryCount: 1, storeId: "inherited-store", recallError: "inherited-error",
      recallStartedAt: recall().data.recallStartedAt, recallEndedAt: recall().data.recallEndedAt,
      errorClass: "InheritedError", errorCode: "InheritedError", ok: false }).map(([key, value]) => [key,
        { get() { getterReads++; return value; }, configurable: true }]));
    const inherited = (data: JsonObject = {}) => Object.create(Object.defineProperties({}, prototype),
      Object.fromEntries(Object.entries(data).map(([key, value]) => [key, { value, enumerable: true, writable: true }]))) as JsonObject;
    const ownRecall = recall();
    await record(resolution,
      { ...event("run.started", 0), data: inherited() },
      { ...event("tool.started", 100), data: inherited({ name: "lookup" }) },
      { ...event("tool.finished", 740), data: inherited({ name: "lookup", callId: "own-call" }) },
      { ...recall(), data: inherited() },
      { ...ownRecall, data: inherited({ queryCount: 1, recallStartedAt: ownRecall.data.recallStartedAt!, recallEndedAt: ownRecall.data.recallEndedAt! }) },
      { ...recall(), data: inherited({ queryCount: 1 }) },
      Object.create(event("memory.recalled", 1000, ownRecall.data)) as TraceEvent,
      { ...event("run.finished", 1600), data: inherited() });
    await resolution.egress!.flush();
    expect(getterReads).toBe(0);
    for (const [name, attributes] of [
      [TOOL_DURATION, { "gen_ai.tool.name": "lookup", "gen_ai.tool.type": "function" }],
      [AGENT_DURATION, { "gen_ai.operation.name": "invoke_agent" }],
      [RETRIEVAL_DURATION, { "gen_ai.operation.name": "retrieval" }]
    ] as const) {
      expect(metric(name).histogram.dataPoints).toHaveLength(1);
      expect(metric(name).histogram.dataPoints[0]!.count).toBe("1");
      expect(attrs(metric(name).histogram.dataPoints[0]!)).toEqual(attributes);
    }
  });

  it("requires own valid measured recall timing and ignores incomplete or backwards operation pairs", async () => {
    const resolution = begin(LATEST);
    await record(resolution, recall(), event("memory.recalled", 1000, { latencyMs: 160 }),
      recall({ recallStartedAt: null }), recall({ recallEndedAt: "not-a-time" }),
      recall({ recallEndedAt: new Date(1_700_000_000_700).toISOString() }),
      recall({ recallEndedAt: new Date(1_700_000_001_001).toISOString() }),
      event("tool.finished", 100, { name: "unmatched" }), event("run.finished", 100),
      event("run.started", 500), event("run.failed", 400),
      event("tool.started", 500, { name: "unfinished" }), event("tool.finished", 400, { name: "unfinished" }));
    await closeDefaultTraceEgress();
    expect(metrics().map(item => item.name)).toEqual([RETRIEVAL_DURATION]);
    expect(metric(RETRIEVAL_DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.16 });
  });

  it("bounds agent and tool names and categorizes unsafe identifiers and errors without leaking content", async () => {
    const resolution = begin(LATEST);
    const unsafe = "https://user:password@fixture.invalid/store";
    await record(resolution, event("run.started", 0, { agentName: "a".repeat(200) }),
      event("tool.started", 100, { name: "t".repeat(200) }),
      event("tool.finished", 740, { name: "t".repeat(200), ok: false, errorClass: unsafe }),
      recall({ storeId: unsafe, recallError: "private failure", errorType: unsafe }),
      event("run.failed", 1600, { errorCode: unsafe }));
    await resolution.egress!.flush();
    expect(attrs(metric(AGENT_DURATION).histogram.dataPoints[0]!)).toEqual({
      "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "a".repeat(128), "error.type": "agent_error" });
    expect(attrs(metric(TOOL_DURATION).histogram.dataPoints[0]!)).toEqual({
      "gen_ai.tool.name": "t".repeat(128), "gen_ai.tool.type": "function", "gen_ai.agent.name": "a".repeat(128), "error.type": "tool_error" });
    expect(attrs(metric(RETRIEVAL_DURATION).histogram.dataPoints[0]!)).toEqual({
      "gen_ai.operation.name": "retrieval", "error.type": "retrieval_error" });
    const payload = JSON.stringify(metricPosts().map(post => post.body));
    for (const forbidden of [unsafe, "private", "a".repeat(129), "t".repeat(129)]) expect(payload).not.toContain(forbidden);
  });

  it("keeps one tool observation for a supported tool name longer than 512 characters, exporting a bounded name", async () => {
    const resolution = begin(LATEST);
    const longName = "n".repeat(600);
    await record(resolution, event("run.started", 0, { agentName: "agent" }),
      event("tool.started", 100, { name: longName, callId: "call-long" }),
      event("tool.finished", 740, { name: longName, callId: "call-long", ok: true }),
      event("run.finished", 900, {}));
    await resolution.egress!.flush();
    const points = metric(TOOL_DURATION).histogram.dataPoints;
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ count: "1", sum: 0.64 });
    expect(attrs(points[0]!)["gen_ai.tool.name"]).toBe("n".repeat(128));
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("n".repeat(129));
  });

  it("never pairs a long call id with a short call id that spells its digest", async () => {
    const { createHash } = await import("node:crypto");
    const resolution = begin(LATEST);
    const long = "L".repeat(600), alias = `sha256:${createHash("sha256").update(long).digest("hex")}`;
    await record(resolution, event("run.started", 0, { agentName: "agent" }),
      event("tool.started", 100, { name: "lookup", callId: long }),
      event("tool.started", 200, { name: "lookup", callId: alias }),
      event("tool.finished", 400, { name: "lookup", callId: alias, ok: true }),
      event("tool.finished", 900, { name: "lookup", callId: long, ok: true }),
      event("run.finished", 1000, {}));
    await resolution.egress!.flush();
    const point = metric(TOOL_DURATION).histogram.dataPoints[0]!;
    expect(point).toMatchObject({ count: "2", sum: 1.0 });
  });

  it("keeps agent metric counts, buckets and start timestamps cumulative across two exports and replay", async () => {
    const resolution = begin({ ...LATEST, OTEL_TRACES_SAMPLER: "parentbased_always_on" });
    for (const run of [0, 1]) {
      const events = agentEvents().map(item => ({ ...item, runId: `private-run-${run}` }));
      await record(resolution, ...events, ...events);
      await resolution.egress!.flush();
    }
    expect(metricPosts()).toHaveLength(2);
    for (const name of AGENT_METRICS) {
      const before = metric(name, metricPosts()[0]).histogram.dataPoints[0]!;
      const after = metric(name).histogram.dataPoints;
      expect(before.count).toBe("1");
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ count: "2", sum: before.sum * 2, attributes: before.attributes,
        explicitBounds: before.explicitBounds, startTimeUnixNano: before.startTimeUnixNano,
        bucketCounts: before.bucketCounts.map(value => String(Number(value) * 2)) });
    }
  });

  it("counts agent histograms independently of trace sampling", async () => {
    const resolution = begin({ ...LATEST, OTEL_TRACES_SAMPLER: "always_off" });
    await record(resolution, ...agentEvents());
    await resolution.egress!.flush();
    expect(metrics().map(item => item.name).sort()).toEqual([...AGENT_METRICS].sort());
    for (const name of AGENT_METRICS) expect(metric(name).histogram.dataPoints[0]!.count).toBe("1");
    expect(posts.every(post => post.url.endsWith("/v1/metrics"))).toBe(true);
  });
});

describe("GenAI client metrics through the default core trace sink", () => {
  it("CONTROL: exports only legacy instruments by default for chat and embedding events", async () => {
    const resolution = begin();
    await record(resolution, request(), embedding(), response(1280));
    await resolution.egress!.flush();
    expect(metrics().map(item => item.name).sort()).toEqual([TOKENS, DURATION].sort());
    expect(metric(DURATION).histogram.dataPoints).toHaveLength(1);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1.28 });
    expect(tokenPoint("input")).toMatchObject({ count: "1", sum: 16 });
    expect(tokenPoint("output")).toMatchObject({ count: "1", sum: 4 });
  });

  it("dual-emits latest GenAI histograms with units, buckets, bounded attributes and reasoning-inclusive values", async () => {
    const resolution = begin(LATEST);
    await record(resolution, request(0, { messages: ["private prompt"] }),
      embedding({ input: ["private embedding input"], vector: [0.123456789], usage: { inputTokens: 999, outputTokens: 999 } }),
      response(1280, { usage: { inputTokens: 16, outputTokens: 5, reasoningTokens: 8 }, timeToFirstChunkMs: 250,
        content: "private answer", responseId: "private-response" }));
    await resolution.egress!.flush();
    expect(metrics().map(item => item.name).sort()).toEqual([
      TOKENS, DURATION, FIRST_CHUNK, INFERENCE_DURATION, EMBEDDINGS_DURATION, INPUT_TOKENS, OUTPUT_TOKENS,
      EMBEDDING_INPUT_TOKENS, COUNTERS[0], COUNTERS[1], COUNTERS[4]
    ].sort());
    for (const [name, unit, sum, bounds, bucket, attributes] of [
      [INFERENCE_DURATION, "s", 1.28, DURATION_BOUNDS, 7, CALL_ATTRS],
      [EMBEDDINGS_DURATION, "s", 0.64, DURATION_BOUNDS, 6, EMBEDDING_ATTRS],
      [INPUT_TOKENS, "{token}", 16, TOKEN_BOUNDS, 2, CALL_ATTRS],
      [OUTPUT_TOKENS, "{token}", 13, TOKEN_BOUNDS, 2, CALL_ATTRS],
      [FIRST_CHUNK, "s", 0.25, DURATION_BOUNDS, 5, CALL_ATTRS]
    ] as const) {
      const item = metric(name);
      expect(item).toMatchObject({ unit, histogram: { aggregationTemporality: 2 } });
      expect(item.histogram.dataPoints).toHaveLength(1);
      const point = item.histogram.dataPoints[0]!;
      expect(attrs(point)).toEqual(attributes);
      expect(point).toMatchObject({ count: "1", sum, explicitBounds: bounds });
      expect(point.bucketCounts).toEqual(Array.from({ length: bounds.length + 1 }, (_, index) => index === bucket ? "1" : "0"));
    }
    expect(metric(DURATION).histogram).toEqual(metric(INFERENCE_DURATION).histogram);
    expect(tokenPoint("input")).toMatchObject({ count: "1", sum: 16 });
    expect(tokenPoint("output")).toMatchObject({ count: "1", sum: 13 });
    expect(attrs(tokenPoint("output"))).toEqual({ ...CALL_ATTRS, "gen_ai.token.type": "output" });
    const payload = JSON.stringify(metricPosts().map(post => post.body));
    expect(payload).not.toContain("private");
    expect(payload).not.toContain("0.123456789");
  });

  it.each([false, true])("exports embeddings duration and input tokens for an opted-in standalone embedding with failed=%s", async failed => {
    const resolution = begin(LATEST);
    const ended = embedding({ failed, errorType: "EmbeddingError", error: "private embedding failure",
      timeToFirstChunkMs: 25, usage: { inputTokens: 100, outputTokens: 10 } });
    await record(resolution, ended, ended);
    await resolution.egress!.flush();
    expect(metrics().map(item => item.name)).toEqual([EMBEDDINGS_DURATION, EMBEDDING_INPUT_TOKENS]);
    expect(metric(EMBEDDING_INPUT_TOKENS).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 123, explicitBounds: TOKEN_BOUNDS });
    expect(attrs(metric(EMBEDDING_INPUT_TOKENS).histogram.dataPoints[0]!))
      .toEqual({ ...EMBEDDING_ATTRS, ...(failed ? { "error.type": "EmbeddingError" } : {}) });
    expect(metric(EMBEDDINGS_DURATION).histogram.dataPoints).toHaveLength(1);
    const point = metric(EMBEDDINGS_DURATION).histogram.dataPoints[0]!;
    expect(point).toMatchObject({ count: "1", sum: 0.64, explicitBounds: DURATION_BOUNDS });
    expect(attrs(point)).toEqual({ ...EMBEDDING_ATTRS, ...(failed ? { "error.type": "EmbeddingError" } : {}) });
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("private");
  });

  it.each(["", "http", "gen_ai_latest_experimental_suffix", "prefix_gen_ai_latest_experimental", "GEN_AI_LATEST_EXPERIMENTAL"])(
    "CONTROL: keeps legacy-only emission for nonmatching semconv opt-in %j", async value => {
      const resolution = begin({ OTEL_SEMCONV_STABILITY_OPT_IN: value });
      await record(resolution, request(), embedding(), response());
      await resolution.egress!.flush();
      expect(metrics().map(item => item.name).sort()).toEqual([TOKENS, DURATION].sort());
    }
  );

  it("enables dual emission for an exact trimmed opt-in among other comma-separated values without duplicate observations", async () => {
    const resolution = begin({ OTEL_SEMCONV_STABILITY_OPT_IN: " http, gen_ai_latest_experimental ,database,gen_ai_latest_experimental, " });
    await record(resolution, request(), embedding(), response());
    await resolution.egress!.flush();
    for (const name of [INFERENCE_DURATION, EMBEDDINGS_DURATION, INPUT_TOKENS, OUTPUT_TOKENS]) {
      expect(metric(name).histogram.dataPoints).toHaveLength(1);
      expect(metric(name).histogram.dataPoints[0]!.count).toBe("1");
    }
  });

  it("separates memoized egress for the semconv opt-in and reuses each unchanged configuration", async () => {
    const legacy = begin();
    const latest = begin(LATEST);
    expect(latest.egress).not.toBe(legacy.egress);
    expect(begin(LATEST).egress).toBe(latest.egress);
    expect(begin().egress).toBe(legacy.egress);
    await record(latest, request(), response());
    await latest.egress!.flush();
    expect(metric(INFERENCE_DURATION).histogram.dataPoints[0]!.count).toBe("1");
    await record(legacy, request(), response());
    await legacy.egress!.flush();
    expect(metrics().map(item => item.name).sort()).toEqual([TOKENS, DURATION].sort());
  });

  it("keeps legacy and latest cumulative counts, buckets and start timestamps consistent across two exports", async () => {
    const resolution = begin(LATEST);
    for (const turn of [0, 1]) {
      const events = [request(turn * 2000, { turn }), embedding(), response(turn * 2000 + 1280,
        { turn, usage: { inputTokens: 16, outputTokens: 5, reasoningTokens: 8 }, timeToFirstChunkMs: 250 })];
      await record(resolution, ...events, ...events);
      await resolution.egress!.flush();
    }
    expect(metricPosts()).toHaveLength(2);
    const first = metricPosts()[0]!;
    for (const name of [TOKENS, DURATION, FIRST_CHUNK, INFERENCE_DURATION, EMBEDDINGS_DURATION, INPUT_TOKENS, OUTPUT_TOKENS]) {
      const before = metric(name, first).histogram.dataPoints;
      const after = metric(name).histogram.dataPoints;
      expect(after).toHaveLength(before.length);
      for (const [index, point] of before.entries()) {
        expect(point.count).toBe("1");
        expect(after[index]).toMatchObject({ attributes: point.attributes, count: "2", sum: point.sum * 2,
          explicitBounds: point.explicitBounds, startTimeUnixNano: point.startTimeUnixNano,
          bucketCounts: point.bucketCounts.map(value => String(Number(value) * 2)) });
      }
    }
  });

  it("CONTROL: ignores inherited semconv opt-in getters without changing the memoized legacy emitter", async () => {
    let getterReads = 0;
    const inherited = Object.assign(Object.create({ get OTEL_SEMCONV_STABILITY_OPT_IN() {
      getterReads++; return LATEST.OTEL_SEMCONV_STABILITY_OPT_IN;
    } }), ENV) as Record<string, string | undefined>;
    const resolution = resolveDefaultTraceSinkDetail(inherited);
    expect(resolution.egress).toBe(begin().egress);
    await record(resolution, request(), embedding(), response());
    await resolution.egress!.flush();
    expect(getterReads).toBe(0);
    expect(metrics().map(item => item.name).sort()).toEqual([TOKENS, DURATION].sort());
  });

  it("ignores invalid and inherited embedding timing without disturbing opted-in chat pairing", async () => {
    const resolution = begin(LATEST);
    const valid = embedding();
    const inherited = Object.assign(Object.create(valid.data), { turn: 0 });
    await record(resolution, request(), valid, { ...embedding(), data: inherited as JsonObject },
      embedding({ embeddingStartedAt: null }), embedding({ embeddingEndedAt: "not-a-time" }),
      embedding({ embeddingEndedAt: new Date(1_699_999_999_999).toISOString() }),
      response(1280));
    await resolution.egress!.flush();
    expect(metric(EMBEDDINGS_DURATION).histogram.dataPoints).toHaveLength(1);
    expect(metric(EMBEDDINGS_DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.64 });
    expect(metric(INFERENCE_DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1.28 });
    expect(metric(INPUT_TOKENS).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 16 });
  });

  it("records token usage and duration once per call with semconv attributes, units and buckets", async () => {
    const resolution = begin();
    await record(resolution, request(), response(1280));
    await resolution.egress!.flush();
    expect(metricPosts()[0]!.url).toBe("http://collector.invalid/v1/metrics");
    expect(metricPosts()[0]!.init.method).toBe("POST");
    expect(new Headers(metricPosts()[0]!.init.headers).get("content-type")).toBe("application/json");
    expect(metric(TOKENS)).toMatchObject({ unit: "{token}", histogram: { aggregationTemporality: 2 } });
    expect(metric(TOKENS).histogram.dataPoints).toHaveLength(2);
    for (const [type, sum, bucket] of [["input", 16, 2], ["output", 4, 1]] as const) {
      const point = tokenPoint(type);
      expect(attrs(point)).toEqual({ ...CALL_ATTRS, "gen_ai.token.type": type });
      expect(point).toMatchObject({ count: "1", sum, explicitBounds: TOKEN_BOUNDS });
      expect(point.bucketCounts).toEqual(Array.from({ length: TOKEN_BOUNDS.length + 1 }, (_, index) => index === bucket ? "1" : "0"));
      expect(point.startTimeUnixNano).toMatch(/^\d+$/);
      expect(BigInt(point.timeUnixNano)).toBeGreaterThanOrEqual(BigInt(point.startTimeUnixNano));
    }
    expect(metric(DURATION)).toMatchObject({ unit: "s", histogram: { aggregationTemporality: 2 } });
    expect(metric(DURATION).histogram.dataPoints).toHaveLength(1);
    const point = metric(DURATION).histogram.dataPoints[0]!;
    expect(attrs(point)).toEqual(CALL_ATTRS);
    expect(point).toMatchObject({ count: "1", sum: 1.28, explicitBounds: DURATION_BOUNDS });
    expect(point.bucketCounts).toEqual(Array.from({ length: DURATION_BOUNDS.length + 1 }, (_, index) => index === 7 ? "1" : "0"));
  });

  it.each([
    ["mixed", 5, 8, 13],
    ["all-reasoning", 0, 8, 8],
    ["largest safe sum", Number.MAX_SAFE_INTEGER - 1, 1, Number.MAX_SAFE_INTEGER]
  ] as const)("records reasoning-inclusive output for %s usage", async (_label, outputTokens, reasoningTokens, generated) => {
    const resolution = begin();
    await record(resolution, request(), response(1000, { usage: { inputTokens: 0, outputTokens, reasoningTokens, totalTokens: generated } }));
    await resolution.egress!.flush();
    expect(tokenPoint("input")).toMatchObject({ count: "1", sum: 0 });
    expect(tokenPoint("output")).toMatchObject({ count: "1", sum: generated });
    expect(metric(TOKENS).histogram.dataPoints).toHaveLength(2);
  });

  it("records reasoning-inclusive output from an unretracted stream failure", async () => {
    const resolution = begin();
    await record(resolution, request(), event("model.stream.failed", 100, { usage: { outputTokens: 5, reasoningTokens: 8 } }),
      event("run.failed", 250, { usage: { outputTokens: 100, reasoningTokens: 50 } }));
    await resolution.egress!.flush();
    expect(tokenPoint("output")).toMatchObject({ count: "1", sum: 13 });
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.1 });
  });

  it("omits output observations whose reasoning-inclusive sum is unsafe", async () => {
    const resolution = begin();
    await record(resolution, request(), response(1000, { usage: { outputTokens: Number.MAX_SAFE_INTEGER, reasoningTokens: 1 } }));
    await resolution.egress!.flush();
    expect(metrics().some(item => item.name === TOKENS)).toBe(false);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1 });
  });

  it("CONTROL: keeps output observations unchanged for absent, zero, invalid or inherited reasoning", async () => {
    const resolution = begin();
    const usages: JsonObject[] = [
      { outputTokens: 5 },
      ...[0, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "8", null, true]
        .map(reasoningTokens => ({ outputTokens: 5, reasoningTokens })),
      Object.assign(Object.create({ reasoningTokens: 8 }), { outputTokens: 5 }) as JsonObject
    ];
    for (const [turn, usage] of usages.entries()) {
      await record(resolution, request(0, { turn }), response(1000, { turn, usage }));
    }
    await resolution.egress!.flush();
    expect(tokenPoint("output")).toMatchObject({ count: String(usages.length), sum: usages.length * 5 });
    expect(metric(TOKENS).histogram.dataPoints).toHaveLength(1);
  });

  it("CONTROL: does not fabricate output observations from absent, invalid or inherited visible counts", async () => {
    const resolution = begin();
    const usages: JsonObject[] = [
      { reasoningTokens: 8 },
      ...[-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "5", null, true]
        .map(outputTokens => ({ outputTokens, reasoningTokens: 8 })),
      Object.assign(Object.create({ outputTokens: 5 }), { reasoningTokens: 8 }) as JsonObject
    ];
    for (const [turn, usage] of usages.entries()) {
      await record(resolution, request(0, { turn }), response(1000, { turn, usage }));
    }
    await resolution.egress!.flush();
    expect(metrics().some(item => item.name === TOKENS)).toBe(false);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: String(usages.length), sum: usages.length });
  });

  it.each(["run.finished", "run.failed", "run.cancelled"] as const)(
    "CONTROL: ignores aggregate reasoning usage when %s closes an unfinished call", async (kind) => {
      const resolution = begin();
      await record(resolution, request(), event(kind, 250, { usage: { inputTokens: 100, outputTokens: 5, reasoningTokens: 8 } }));
      await resolution.egress!.flush();
      expect(metrics().some(item => item.name === TOKENS)).toBe(false);
      expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.25 });
    }
  );

  it("pairs interleaved calls by trace, run and turn and aggregates matching series", async () => {
    const resolution = begin();
    for (const [traceId, runId, turn] of [["trace-a", "run-a", 0], ["trace-b", "run-a", 0], ["trace-a", "run-b", 0], ["trace-a", "run-a", 1]] as const) {
      await record(resolution, { ...request(0, { turn }), traceId, runId });
    }
    for (const [traceId, runId, turn] of [["trace-a", "run-a", 1], ["trace-b", "run-a", 0], ["trace-a", "run-b", 0], ["trace-a", "run-a", 0]] as const) {
      await record(resolution, { ...response(1000, { turn }), traceId, runId });
    }
    await resolution.egress!.flush();
    expect(tokenPoint("input")).toMatchObject({ count: "4", sum: 64 });
    expect(metric(DURATION).histogram.dataPoints).toHaveLength(1);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "4", sum: 4 });
  });

  it("counts unsampled calls before the always_off trace sampler", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off" });
    await record(resolution, request(), response());
    await resolution.egress!.flush();
    expect(metric(DURATION).histogram.dataPoints[0]!.count).toBe("1");
    expect(tokenPoint("input").sum).toBe(16);
    expect(posts.every(post => post.url.endsWith("/v1/metrics"))).toBe(true);
    expect(resolution.egress!.stats().dropped.sampled_out).toBe(2);
  });

  it("counts calls even when the trace queue evicts their spans", async () => {
    const resolution = begin({ OMEGA_OTEL_MAX_QUEUE: "1" });
    await record(resolution, request(), { ...request(), traceId: "other-trace" }, response());
    await resolution.egress!.flush();
    expect(resolution.egress!.stats().dropped.queue_full).toBeGreaterThan(0);
    expect(metric(DURATION).histogram.dataPoints[0]!.count).toBe("1");
    expect(tokenPoint("input").sum).toBe(16);
  });

  it("does not count parent-based sampler replay as another completed call", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "parentbased_always_on" });
    await record(resolution, request(), response(), event("run.started", 0));
    await resolution.egress!.flush();
    expect(metric(DURATION).histogram.dataPoints[0]!.count).toBe("1");
    expect(tokenPoint("input").count).toBe("1");
  });

  it("sets bounded error.type for model.failed without exporting the message", async () => {
    const resolution = begin();
    await record(resolution, request(), event("model.failed", 500, { errorClass: "RateLimitError", error: "private failure content" }));
    await resolution.egress!.flush();
    expect(attrs(metric(DURATION).histogram.dataPoints[0]!)).toEqual({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": "omega",
      "gen_ai.request.model": "requested-model", "error.type": "RateLimitError" });
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.5 });
    expect(metrics().some(item => item.name === TOKENS)).toBe(false);
    expect(JSON.stringify(metricPosts())).not.toContain("private failure content");
  });

  it("closes non-streaming failures from run.failed with a safe error fallback", async () => {
    const resolution = begin();
    await record(resolution, request(), event("run.failed", 250, { errorClass: "private text with spaces" }));
    await resolution.egress!.flush();
    expect(attrs(metric(DURATION).histogram.dataPoints[0]!)["error.type"]).toBe("model_error");
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.25 });
  });

  it("does not count a retracted stream failure as a second model call", async () => {
    const resolution = begin();
    await record(resolution, request(), event("model.stream.failed", 100, { errorClass: "TransientError" }));
    await vi.advanceTimersByTimeAsync(50);
    expect(metricPosts().flatMap(post => metrics(post)).some(item => item.name === DURATION)).toBe(false);
    await record(resolution, event("model.stream.retracted", 150), response());
    await resolution.egress!.flush();
    expect(metric(DURATION).histogram.dataPoints).toHaveLength(1);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1 });
    expect(attrs(metric(DURATION).histogram.dataPoints[0]!)).toEqual(CALL_ATTRS);
  });

  it("flushes an unretracted stream failure at its failure time on default egress close", async () => {
    const resolution = begin();
    await record(resolution, request(), event("model.stream.failed", 100, { errorClass: "StreamError" }));
    await closeDefaultTraceEgress();
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.1 });
    expect(attrs(metric(DURATION).histogram.dataPoints[0]!)["error.type"]).toBe("StreamError");
  });

  it("does not count run-terminal aggregate usage as another model call's usage", async () => {
    const resolution = begin();
    await record(resolution, request(), response(), request(2000, { turn: 1 }),
      event("run.failed", 2500, { usage: { inputTokens: 32, outputTokens: 8 } }));
    await resolution.egress!.flush();
    expect(metric(TOKENS).histogram.dataPoints).toHaveLength(2);
    expect(tokenPoint("input")).toMatchObject({ count: "1", sum: 16 });
    expect(tokenPoint("output")).toMatchObject({ count: "1", sum: 4 });
    expect(metric(DURATION).histogram.dataPoints.map(point => point.sum).sort()).toEqual([0.5, 1]);
  });

  it("emits duration only when usage is absent", async () => {
    const resolution = begin();
    await record(resolution, request(), response(1000, { usage: null }));
    await resolution.egress!.flush();
    expect(metrics().some(item => item.name === TOKENS)).toBe(false);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1 });
  });

  it("records explicit zero tokens without fabricating absent output usage", async () => {
    const resolution = begin();
    await record(resolution, request(), response(0, { usage: { inputTokens: 0 } }));
    await resolution.egress!.flush();
    expect(metric(TOKENS).histogram.dataPoints).toHaveLength(1);
    expect(tokenPoint("input")).toMatchObject({ count: "1", sum: 0 });
    expect(tokenPoint("input").bucketCounts[0]).toBe("1");
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0 });
  });

  it("rejects negative, fractional, nonfinite and unsafe token counts", async () => {
    const resolution = begin();
    const invalid = [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "16"];
    for (const [turn, value] of invalid.entries()) {
      await record(resolution, request(0, { turn }), response(1000, { turn, usage: { inputTokens: value, outputTokens: value } }));
    }
    await resolution.egress!.flush();
    expect(metrics().some(item => item.name === TOKENS)).toBe(false);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: String(invalid.length), sum: invalid.length });
  });

  it("places values beyond explicit boundaries in the overflow buckets", async () => {
    const resolution = begin();
    await record(resolution, request(), response(100_000, { usage: { inputTokens: 100_000_000 } }));
    await resolution.egress!.flush();
    expect(tokenPoint("input").bucketCounts.at(-1)).toBe("1");
    expect(metric(DURATION).histogram.dataPoints[0]!.bucketCounts.at(-1)).toBe("1");
  });

  it("ignores unmatched and duplicate responses and unfinished requests", async () => {
    const resolution = begin();
    const started = request();
    const ended = response();
    await record(resolution, { ...response(), runId: "other-run" }, started, started, ended, ended, request(2000, { turn: 1 }));
    await closeDefaultTraceEgress();
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1 });
    expect(tokenPoint("input")).toMatchObject({ count: "1", sum: 16 });
  });

  it("keeps cumulative counts and the start timestamp across two exports", async () => {
    const resolution = begin();
    await record(resolution, request(), response());
    await resolution.egress!.flush();
    const first = metricPosts()[0]!;
    await vi.advanceTimersByTimeAsync(50);
    await record(resolution, request(2000, { turn: 1 }), response(3000, { turn: 1 }));
    await resolution.egress!.flush();
    expect(metric(DURATION, first).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1 });
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "2", sum: 2,
      startTimeUnixNano: metric(DURATION, first).histogram.dataPoints[0]!.startTimeUnixNano });
  });

  it("never exports content, response ids, run ids or trace ids as metric attributes", async () => {
    const resolution = begin();
    await record(resolution, request(0, { messages: ["private prompt"], sessionId: "private-session" }),
      response(1000, { responseId: "private-response", content: "private answer", custom: "private-custom" }));
    await resolution.egress!.flush();
    for (const item of metrics()) for (const point of item.histogram.dataPoints) {
      expect(Object.keys(attrs(point)).sort()).toEqual([...Object.keys(CALL_ATTRS), ...(item.name === TOKENS ? ["gen_ai.token.type"] : [])].sort());
    }
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("private");
  });

  it("exports periodically with the default interval and stops the timer on close", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off", OTEL_METRIC_EXPORT_INTERVAL: undefined });
    await record(resolution, request(), response());
    await vi.advanceTimersByTimeAsync(59_999);
    expect(metricPosts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(metricPosts()).toHaveLength(1);
    await closeDefaultTraceEgress();
    const count = posts.length;
    await record(resolution, request(2000, { turn: 1 }), response(3000, { turn: 1 }));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(posts).toHaveLength(count);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("supports a metrics-only endpoint without inventing a traces destination", async () => {
    const resolution = begin({ OTEL_EXPORTER_OTLP_ENDPOINT: undefined, OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://metrics.invalid/custom/" });
    await record(resolution, request(), response());
    await resolution.egress!.flush();
    expect(metric(DURATION).histogram.dataPoints[0]!.count).toBe("1");
    expect(posts.every(post => post.url === "http://metrics.invalid/custom/")).toBe(true);
  });

  it("uses signal-specific endpoint, headers and timeout ahead of common settings", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const resolution = begin({ OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://metrics.invalid/custom/",
      OTEL_EXPORTER_OTLP_HEADERS: "x-common=common", OTEL_EXPORTER_OTLP_METRICS_HEADERS: "x-metrics=hello%20world",
      OTEL_EXPORTER_OTLP_TIMEOUT: "900", OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: "123" });
    await record(resolution, request(), response());
    await resolution.egress!.flush();
    const post = metricPosts().at(-1)!;
    expect(post.url).toBe("http://metrics.invalid/custom/");
    expect(new Headers(post.init.headers).get("x-metrics")).toBe("hello world");
    expect(new Headers(post.init.headers).has("x-common")).toBe(false);
    expect(timeout).toHaveBeenCalledWith(123);
    expect(post.init.redirect).toBe("error");
  });

  it("memoizes one emitter per configuration and separates every metrics setting", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const original = begin();
    const same = begin();
    expect(same.egress).toBe(original.egress);
    const settings = { OTEL_METRICS_EXPORTER: "none", OTEL_SDK_DISABLED: "true",
      OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://other.invalid/metrics", OTEL_EXPORTER_OTLP_METRICS_HEADERS: "x-fixture=one",
      OTEL_EXPORTER_OTLP_METRICS_TIMEOUT: "200", OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "grpc", OTEL_METRIC_EXPORT_INTERVAL: "80" };
    for (const [name, value] of Object.entries(settings)) expect(begin({ [name]: value }).egress, name).not.toBe(original.egress);
    await record(original, request());
    await record(same, response());
    await original.egress!.flush();
    expect(tokenPoint("input").count).toBe("1");
  });

  it("does not repeatedly retry a failed idle flush but retries on the next periodic tick", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off" });
    vi.mocked(fetch).mockRejectedValue(new Error("fixture collector unavailable"));
    await record(resolution, request(), response());
    await expect(resolution.egress!.flush()).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    await resolution.egress!.flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["network rejection", "HTTP 503"] as const)("retries a failed periodic export once on close after %s without new measurements", async failure => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off" });
    if (failure === "network rejection") vi.mocked(fetch).mockRejectedValueOnce(new Error("fixture collector unavailable"));
    else vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await record(resolution, request(), response());
    await vi.advanceTimersByTimeAsync(50);
    expect(fetch).toHaveBeenCalledTimes(1);
    const failedPayload = JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body)) as Payload;
    await resolution.egress!.flush();
    await resolution.egress!.flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    await closeDefaultTraceEgress();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(metricPosts()).toHaveLength(1);
    expect(metricPosts()[0]!.body).toEqual(failedPayload);
    expect(tokenPoint("input")).toMatchObject({ count: "1", sum: 16 });
    expect(tokenPoint("output")).toMatchObject({ count: "1", sum: 4 });
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 1 });
    resolution.egress!.close();
    await resolution.egress!.flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("attempts an undelivered revision only once on close even when the retry fails", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off" });
    vi.mocked(fetch).mockRejectedValue(new Error("fixture collector unavailable"));
    await record(resolution, request(), response());
    await vi.advanceTimersByTimeAsync(50);
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(closeDefaultTraceEgress()).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    resolution.egress!.close();
    resolution.egress!.close();
    await resolution.egress!.flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("CONTROL: does not resend a delivered revision on close", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off" });
    await record(resolution, request(), response());
    await vi.advanceTimersByTimeAsync(50);
    expect(fetch).toHaveBeenCalledTimes(1);
    await closeDefaultTraceEgress();
    resolution.egress!.close();
    await resolution.egress!.flush();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("distinguishes unset and empty metrics header, timeout and protocol overrides", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const common = { OTEL_EXPORTER_OTLP_HEADERS: "x-common=fixture", OTEL_EXPORTER_OTLP_TIMEOUT: "123" };
    const original = begin(common);
    for (const name of ["OTEL_EXPORTER_OTLP_METRICS_HEADERS", "OTEL_EXPORTER_OTLP_METRICS_TIMEOUT", "OTEL_EXPORTER_OTLP_METRICS_PROTOCOL"]) {
      expect(begin({ ...common, [name]: "" }).egress, name).not.toBe(original.egress);
    }
  });

  it("CONTROL: stays off without the explicit otlp metrics exporter", async () => {
    for (const value of [undefined, "", "none", "console"]) {
      const resolution = begin({ OTEL_METRICS_EXPORTER: value });
      await record(resolution, request(), response());
      await resolution.egress!.flush();
    }
    expect(metricPosts()).toHaveLength(0);
    expect(posts.length).toBeGreaterThan(0);
  });

  it("CONTROL: stays off when the OTel SDK is disabled", async () => {
    const resolution = begin({ OTEL_SDK_DISABLED: " true " });
    await record(resolution, request(), response());
    await resolution.egress!.flush();
    expect(metricPosts()).toHaveLength(0);
  });

  it("CONTROL: metrics leave trace payloads unchanged", async () => {
    const events = [request(), response()];
    const off = begin({ OTEL_METRICS_EXPORTER: "none" });
    await record(off, ...events);
    await off.egress!.flush();
    const before = posts.filter(post => post.url.endsWith("/v1/traces")).map(post => post.body);
    posts.length = 0;
    const on = begin();
    await record(on, ...events);
    await on.egress!.flush();
    expect(posts.filter(post => post.url.endsWith("/v1/traces")).map(post => post.body)).toEqual(before);
  });

  it("CONTROL: unsupported metrics protocols disable metrics with one value-free stderr line", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const resolution = begin({ OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "grpc" });
    begin({ OTEL_EXPORTER_OTLP_METRICS_PROTOCOL: "grpc" });
    await record(resolution, request(), response());
    await resolution.egress!.flush();
    expect(metricPosts()).toHaveLength(0);
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0]![0]).toBe("OTEL_EXPORTER_OTLP_METRICS_PROTOCOL supports only http/json; GenAI metrics export disabled.\n");
  });

  it("CONTROL: inherited metadata, usage and Object.prototype getters cannot fabricate measurements", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off" });
    const keys = ["requestModel", "providerName", "responseModel", "inputTokens", "outputTokens", "usage", "errorClass", "turn"];
    const saved = keys.map(key => Object.getOwnPropertyDescriptor(Object.prototype, key));
    let getterReads = 0;
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key, key === "usage"
        ? { configurable: true, get() { getterReads++; return { inputTokens: 999 }; } }
        : { configurable: true, writable: true, value: key === "turn" ? 42 : key.endsWith("Tokens") ? 999 : "inherited-value" });
      await record(resolution,
        { ...event("model.requested", 0), data: {} },
        { ...event("model.responded", 1000), data: { usage: {} } },
        { ...event("model.requested", 2000), data: { turn: 1 } },
        { ...event("model.responded", 3000), data: { turn: 1 } },
        { ...event("model.requested", 4000), data: { turn: 42 } },
        { ...event("model.responded", 5000), data: {} });
    } finally {
      keys.forEach((key, index) => {
        const descriptor = saved[index];
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      });
    }
    await resolution.egress!.flush();
    expect(getterReads).toBe(0);
    expect(metrics().some(item => item.name === TOKENS)).toBe(false);
    expect(metric(DURATION).histogram.dataPoints).toHaveLength(1);
    expect(metric(DURATION).histogram.dataPoints[0]).toMatchObject({ count: "2", sum: 2 });
    expect(attrs(metric(DURATION).histogram.dataPoints[0]!)).toEqual({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": "omega" });
  });

  it("CONTROL: oversized and secret-shaped dimension values are omitted or safely categorized", async () => {
    const resolution = begin({ OTEL_TRACES_SAMPLER: "always_off", OTEL_SERVICE_NAME: "s".repeat(500) });
    const unsafe = ["m".repeat(500), "sk-" + "x".repeat(32), "https://user:password@host.invalid/model"];
    for (const [turn, value] of unsafe.entries()) {
      await record(resolution, request(0, { turn, requestModel: value }),
        response(1000, { turn, providerName: value, responseModel: value }),
        request(2000, { turn: turn + 10, requestModel: value }),
        event("run.failed", 2500, { turn: turn + 10, errorClass: value, errorCode: value }));
    }
    await resolution.egress!.flush();
    for (const value of unsafe) expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain(value);
    for (const item of metrics()) for (const point of item.histogram.dataPoints) {
      expect(attrs(point)["gen_ai.request.model"]).toBeUndefined();
      expect(attrs(point)["gen_ai.response.model"]).toBeUndefined();
      expect(attrs(point)["gen_ai.provider.name"]).toBe("omega");
      if (attrs(point)["error.type"]) expect(attrs(point)["error.type"]).toBe("model_error");
    }
    expect(JSON.stringify(metricPosts().map(post => post.body))).not.toContain("s".repeat(500));
  });

  it("CONTROL: metrics read failures never prevent trace recording", async () => {
    const resolution = begin();
    const started = request();
    Object.defineProperty(started.data, "providerName", { get() { throw new Error("fixture getter failure"); } });
    await record(resolution, started, response());
    await resolution.egress!.flush();
    expect(resolution.egress!.stats().recorded).toBe(2);
    expect(posts.some(post => post.url.endsWith("/v1/traces"))).toBe(true);
  });
});
