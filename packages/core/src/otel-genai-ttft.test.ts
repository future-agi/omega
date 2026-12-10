import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, chatCompletionsModel, createOmega, modelRouter, tool } from "./framework.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { AnthropicMessagesProvider, StructuredResponsesProvider } from "./models.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { OtelEgressSink } from "./otel-egress.js";
import { startOtelGenAiMetrics } from "./otel-genai-metrics.js";
import type { OtlpSpan } from "./otel-export.js";
import { InMemoryTraceSink } from "./tracing.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, ModelProvider, ModelStreamEvent, TraceEvent } from "./types.js";

const ATTRIBUTE = "gen_ai.response.time_to_first_chunk";
const METRIC = "gen_ai.client.inference.time_to_first_chunk";
const BOUNDS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];
const EPOCH = 1_700_000_000_000;
const PRIVATE_TEXT = "private streamed output";
type Format = "OTLP" | "Future AGI";
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
type Point = { count: string; sum: number; explicitBounds: number[]; bucketCounts: string[];
  attributes: Array<{ key: string; value: { stringValue: string } }> };
type Metric = { name: string; unit: string; histogram: { aggregationTemporality: number; dataPoints: Point[] } };
type MetricEnvelope = { resourceMetrics: Array<{ scopeMetrics: Array<{ metrics: Metric[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));
const chatOf = (spans: OtlpSpan[]) => spans.find(span => span.name.startsWith("chat "))!;
let elapsed = 0;

beforeEach(() => {
  elapsed = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(EPOCH);
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  vi.stubEnv("OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT", "false");
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

// Advance both wall and monotonic clocks at the provider's await boundary, without real sleeps.
async function delay(ms: number) { elapsed += ms; vi.setSystemTime(EPOCH + elapsed); await Promise.resolve(); }
function streaming(events: () => AsyncIterable<ModelStreamEvent>): ModelProvider {
  return { ...functionModel({ id: "fixture", respond: () => ({ content: PRIVATE_TEXT }) }), stream: events };
}
async function run(model: ModelProvider, streamingMode: "auto" | "off" = "auto", fail: boolean | string = false) {
  const trace = new InMemoryTraceSink();
  const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
  const operation = createOmega({ providers: [model], agents: [assistant], trace, streaming: streamingMode }).run("private prompt", {
    // Presentation may be slow; TTFT ends before this callback, not after it.
    onModelStreamEvent: async event => { if (event.kind === "model.stream.delta" && event.content) await delay(50); }
  });
  if (fail) await expect(operation).rejects.toThrow(typeof fail === "string" ? fail : "fixture stream failure");
  else await operation;
  return trace.events;
}
async function exported(events: readonly TraceEvent[], format: Format): Promise<OtlpSpan[]> {
  if (format === "Future AGI") return encodeFutureAgiTrace(events, { captureContent: false }).flatMap(({ body }) => spansOf(body));
  const bodies: string[] = [];
  const sink = new OtelEgressSink({ endpoint: "http://collector.invalid", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response(null, { status: 200 }); } });
  try { for (const event of events) sink.record(event); await sink.flush(); return bodies.flatMap(spansOf); }
  finally { sink.close(); }
}
async function exportedMetrics(events: readonly TraceEvent[]): Promise<Metric[]> {
  const bodies: MetricEnvelope[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as MetricEnvelope); return new Response(null, { status: 200 });
  }));
  const emitter = startOtelGenAiMetrics({ OTEL_METRICS_EXPORTER: "otlp", OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.invalid" }, {});
  expect(emitter).toBeDefined();
  try { for (const event of events) { emitter!.record(event); emitter!.record(event); } await emitter!.flush(); }
  finally { await emitter!.close(); }
  return bodies.at(-1)?.resourceMetrics.flatMap(r => r.scopeMetrics.flatMap(s => s.metrics)) ?? [];
}
function recorded(data: JsonObject): TraceEvent[] {
  return [
    { id: "start", kind: "run.started", traceId: "trace", runId: "run", timestamp: new Date(EPOCH).toISOString(), data: {} },
    { id: "request", kind: "model.requested", traceId: "trace", runId: "run", timestamp: new Date(EPOCH).toISOString(), data: { turn: 0, model: "fixture" } },
    { id: "response", kind: "model.responded", traceId: "trace", runId: "run", timestamp: new Date(EPOCH + 2000).toISOString(), data },
    { id: "end", kind: "run.finished", traceId: "trace", runId: "run", timestamp: new Date(EPOCH + 2000).toISOString(), data: {} }
  ];
}

async function nativeRawTrace(frames: Array<{ at: number; raw: unknown }>, normalized: "model.stream.delta" | "model.stream.reasoning" | false = "model.stream.delta") {
  const origin = elapsed;
  const model = streaming(async function* () {
    for (const { at, raw } of frames) {
      await delay(Math.max(0, origin + at - elapsed));
      yield { kind: "model.stream.raw", raw };
    }
    if (normalized) yield { kind: normalized, content: PRIVATE_TEXT };
    // The response carries its own raw, so the last raw frame (a TTFT fixture) is not parsed as the final response.
    await delay(500); yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT, raw: {} } };
  });
  const trace = new InMemoryTraceSink();
  const rawReceipts: number[] = [];
  const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
  await createOmega({ providers: [model], agents: [assistant], trace }).run("private prompt", {
    onModelStreamEvent: async event => {
      if (event.kind === "model.stream.raw") { rawReceipts.push(elapsed - origin); await delay(300); }
    }
  });
  return { events: trace.events, rawReceipts };
}
async function expectNativeTiming(events: readonly TraceEvent[], ms: number | undefined) {
  const response = events.find(event => event.kind === "model.responded")!;
  expect(Object.hasOwn(response.data, "timeToFirstChunkMs")).toBe(ms !== undefined);
  if (ms !== undefined) expect(response.data.timeToFirstChunkMs).toBe(ms);
  for (const format of ["OTLP", "Future AGI"] as const) {
    const spans = await exported(events, format);
    if (ms === undefined) expect(Object.hasOwn(attrs(chatOf(spans)), ATTRIBUTE)).toBe(false);
    else expect(attrs(chatOf(spans))[ATTRIBUTE]).toEqual({ doubleValue: ms / 1000 });
    expect(JSON.stringify(spans)).not.toContain(PRIVATE_TEXT);
  }
  const metrics = await exportedMetrics(events);
  const metric = metrics.find(item => item.name === METRIC);
  if (ms === undefined) expect(metric).toBeUndefined();
  else {
    expect(metric!.histogram.dataPoints).toHaveLength(1);
    expect(metric!.histogram.dataPoints[0]).toMatchObject({ count: "1", sum: ms / 1000 });
  }
  expect(JSON.stringify(metrics)).not.toContain(PRIVATE_TEXT);
}

// RED expectations are named in the handoff. CONTROL cases intentionally pass on the base revision.
describe("GenAI streaming time to first chunk", () => {
  it.each(["OTLP", "Future AGI"] as const)("exports delayed functionModel first output in seconds through %s", async format => {
    const model = functionModel({ id: "fixture", stream: true, respond: async () => {
      await delay(125); return { content: PRIVATE_TEXT, usage: { inputTokens: 4, outputTokens: 3 } };
    } });
    const events = await run(model);
    const response = events.find(event => event.kind === "model.responded")!;
    expect(Object.hasOwn(response.data, "timeToFirstChunkMs")).toBe(true);
    expect(response.data.timeToFirstChunkMs).toBeCloseTo(125, 6);
    const spans = await exported(events, format);
    expect(attrs(chatOf(spans))[ATTRIBUTE]).toEqual({ doubleValue: 0.125 });
    expect(JSON.stringify(spans)).not.toContain(PRIVATE_TEXT);
    expect(JSON.stringify(spans)).not.toContain("private prompt");
  });

  it("ignores start, empty, role-only and usage-only events and keeps the first non-empty delta", async () => {
    const events = await run(streaming(async function* () {
      await delay(20); yield { kind: "model.stream.started" };
      await delay(20); yield { kind: "model.stream.delta", content: "" };
      await delay(20); yield { kind: "model.stream.delta", content: [{ type: "text", text: "" }] };
      await delay(20); yield { kind: "model.stream.raw", raw: { choices: [{ delta: { role: "assistant" } }] } };
      await delay(20); yield { kind: "model.stream.raw", raw: { usage: { output_tokens: 1 } } };
      await delay(150); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      await delay(500); yield { kind: "model.stream.delta", content: " later" };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    // The content-parts event invokes the presentation callback (50 ms), but is not output.
    expect(attrs(chatOf(await exported(events, "OTLP")))[ATTRIBUTE]).toEqual({ doubleValue: 0.3 });
  });

  it.each([
    ["reasoning", { kind: "model.stream.reasoning", content: PRIVATE_TEXT }],
    ["tool arguments", { kind: "model.stream.tool_call_delta", toolCallDelta: { index: 0, argumentsDelta: "{\"query\":" } }],
    ["tool name", { kind: "model.stream.tool_call_delta", toolCallDelta: { index: 0, name: "lookup", argumentsDelta: "" } }],
    ["refusal text", { kind: "model.stream.delta", content: "I cannot answer this request." }]
  ] satisfies Array<[string, ModelStreamEvent]>)("counts %s as the first chunk before answer text", async (_label, first) => {
    const events = await run(streaming(async function* () {
      await delay(75); yield first;
      await delay(200); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(attrs(chatOf(await exported(events, format)))[ATTRIBUTE]).toEqual({ doubleValue: 0.075 });
  });

  it.each([
    ["reasoning_content", { reasoning_content: PRIVATE_TEXT }],
    ["tool-call name", { tool_calls: [{ index: 0, id: "call-fixture", type: "function", function: { name: "lookup", arguments: "" } }] }],
    ["text", { content: PRIVATE_TEXT }],
    ["refusal", { refusal: PRIVATE_TEXT }]
  ] satisfies Array<[string, JsonObject]>)("times real Chat Completions %s at raw receipt before slow callbacks", async (label, first) => {
    const payloads: Array<JsonObject | string> = [
      { choices: [{ index: 0, delta: first }] },
      { choices: [{ index: 0, delta: { content: "later answer",
        ...(label === "tool-call name" ? { tool_calls: [{ index: 0, function: { arguments: "{}" } }] } : {})
      }, finish_reason: "stop" }] },
      "[DONE]"
    ];
    const fakeFetch = vi.fn(async () => {
      let index = 0;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (index === payloads.length) { controller.close(); return; }
          await delay(index === 0 ? 125 : 500);
          const payload = payloads[index++]!;
          controller.enqueue(new TextEncoder().encode(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`));
        }
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
    });
    // The deadline wrapper prefetches body chunks; pull-driven fake time must not advance ahead of receipt.
    const model = chatCompletionsModel({ id: "fixture", model: "fixture", baseUrl: "http://provider.invalid/v1", apiKey: "", timeoutMs: 0, fetch: fakeFetch });
    const trace = new InMemoryTraceSink();
    const rawReceipts: number[] = [];
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
    await createOmega({ providers: [model], agents: [assistant], trace,
      // Do not execute the fixture's tool; collection and provider normalization still run in full.
      middleware: [{ name: "answer-only", afterModel: response => ({ content: response.content }) }]
    }).run("private prompt", { onModelStreamEvent: async event => {
      if (event.kind === "model.stream.raw") { rawReceipts.push(elapsed); await delay(300); }
    } });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(rawReceipts).toHaveLength(2);
    expect(rawReceipts[0]).toBe(125);
    const responses = trace.events.filter(event => event.kind === "model.responded");
    expect(responses).toHaveLength(1);
    expect(responses[0]!.data.timeToFirstChunkMs).toBe(125);
    for (const format of ["OTLP", "Future AGI"] as const) {
      const spans = await exported(trace.events, format);
      expect(attrs(chatOf(spans))[ATTRIBUTE]).toEqual({ doubleValue: 0.125 });
      expect(JSON.stringify(spans)).not.toContain(PRIVATE_TEXT);
    }
    const metric = (await exportedMetrics(trace.events)).find(item => item.name === METRIC)!;
    expect(metric.histogram.dataPoints).toHaveLength(1);
    expect(metric.histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.125 });
    expect(JSON.stringify(metric)).not.toContain(PRIVATE_TEXT);
  });

  it("omits TTFT when a withheld raw diagnostic (raw undefined) precedes delayed normalization", async () => {
    const model = streaming(async function* () {
      await delay(100); yield { kind: "model.stream.raw", raw: undefined } as unknown as ModelStreamEvent;
      yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      await delay(500); yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    });
    const trace = new InMemoryTraceSink();
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
    await createOmega({ providers: [model], agents: [assistant], trace }).run("private prompt", {
      onModelStreamEvent: async event => { if (event.kind === "model.stream.raw") await delay(300); }
    });
    expect(Object.hasOwn(trace.events.find(event => event.kind === "model.responded")!.data, "timeToFirstChunkMs")).toBe(false);
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(Object.hasOwn(attrs(chatOf(await exported(trace.events, format))), ATTRIBUTE)).toBe(false);
    expect((await exportedMetrics(trace.events)).some(item => item.name === METRIC)).toBe(false);
  });

  it.each([
    ["Bedrock delta", { contentBlockDelta: { delta: { text: PRIVATE_TEXT } } }, "model.stream.delta"],
    ["Bedrock reasoning", { contentBlockDelta: { delta: { reasoningContent: { text: PRIVATE_TEXT } } } }, "model.stream.reasoning"],
    ["Bedrock tool name", { contentBlockStart: { start: { toolUse: { name: "lookup", toolUseId: "call-native" } } } }, false],
    ["Bedrock tool arguments", { contentBlockDelta: { delta: { toolUse: { input: "{\"query\":" } } } }, false],
    ["Gemini", { candidates: [{ content: { parts: [{ text: PRIVATE_TEXT }] } }] }, "model.stream.delta"],
    ["Gemini reasoning", { candidates: [{ content: { parts: [{ text: PRIVATE_TEXT, thought: true }] } }] }, "model.stream.reasoning"],
    ["Gemini tool name in later candidate and part", { candidates: [{ finishReason: "STOP" }, { content: { parts: [{ text: "" }, { functionCall: { name: "lookup", args: {} } }] } }] }, false],
    ["Cohere", { type: "content-delta", delta: { message: { content: { text: PRIVATE_TEXT } } } }, "model.stream.delta"],
    ["Cohere reasoning", { type: "content-delta", delta: { message: { content: { thinking: PRIVATE_TEXT } } } }, "model.stream.reasoning"],
    ["Cohere tool name", { type: "tool-call-start", delta: { message: { tool_calls: { id: "call-native", function: { name: "lookup", arguments: "" } } } } }, false],
    ["Cohere tool arguments", { type: "tool-call-delta", delta: { message: { tool_calls: { function: { arguments: "{\"query\":" } } } } }, false],
    ["Ollama", { message: { role: "assistant", content: PRIVATE_TEXT }, done: false }, "model.stream.delta"],
    ["Ollama reasoning", { message: { content: "", thinking: PRIVATE_TEXT }, done: false }, "model.stream.reasoning"],
    ["Ollama tool name in later call", { message: { tool_calls: [{ function: { name: "" } }, { function: { name: "lookup", arguments: {} } }] }, done: false }, false]
  ] satisfies Array<[string, JsonObject, "model.stream.delta" | "model.stream.reasoning" | false]>)
  ("times native raw-before-normalized %s at receipt before slow callbacks", async (_label, raw, kind) => {
    const { events, rawReceipts } = await nativeRawTrace([{ at: 100, raw }], kind);
    expect(rawReceipts).toEqual([100]);
    expect(elapsed).toBe(900);
    await expectNativeTiming(events, 100);
  });

  it.each([
    ["Bedrock", [
      { messageStart: { role: "assistant" } }, { messageStop: { stopReason: "end_turn" } },
      { metadata: { usage: { outputTokens: 0 } } }, { contentBlockStop: { contentBlockIndex: 0 } },
      { contentBlockStart: { start: {} } }, { contentBlockStart: { start: { toolUse: { name: "", toolUseId: "call-native" } } } },
      { contentBlockDelta: { delta: { text: "" } } }, { contentBlockDelta: { delta: { reasoningContent: { signature: "signature-only" } } } },
      { contentBlockDelta: { delta: { toolUse: { input: "" } } } }
    ], { contentBlockDelta: { delta: { text: PRIVATE_TEXT } } }],
    ["Gemini", [
      { usageMetadata: { candidatesTokenCount: 0 } }, { candidates: [{ finishReason: "STOP" }] },
      { candidates: [{ content: { parts: [{ text: "", thought: true }] } }] }
    ], { candidates: [{ content: { parts: [{ text: PRIVATE_TEXT }] } }] }],
    ["Cohere", [
      { type: "message-start", id: "message-native" }, { type: "message-end", delta: { finish_reason: "COMPLETE" } },
      { type: "content-start", delta: { message: { content: { type: "text" } } } }, { type: "content-end" },
      { type: "content-delta", delta: { message: { content: { text: "", thinking: "" } } } },
      { type: "tool-call-start", delta: { message: { tool_calls: { function: { name: "", arguments: "" } } } } },
      { type: "tool-call-delta", delta: { message: { tool_calls: { function: { arguments: "" } } } } }
    ], { type: "content-delta", delta: { message: { content: { text: PRIVATE_TEXT } } } }],
    ["Ollama", [
      { message: { role: "assistant", content: "" }, done: true },
      { message: { content: "", thinking: "", tool_calls: [] }, done: false }
    ], { message: { content: PRIVATE_TEXT }, done: false }]
  ] satisfies Array<[string, JsonObject[], JsonObject]>)
  ("ignores known native %s controls until the output raw receipt", async (_label, controls, output) => {
    const at = 100 + controls.length * 400;
    const frames: Array<{ at: number; raw: unknown }> = controls.map((raw, index) => ({ at: 100 + index * 400, raw }));
    frames.push({ at, raw: output });
    const { events, rawReceipts } = await nativeRawTrace(frames);
    expect(rawReceipts).toEqual(frames.map(frame => frame.at));
    await expectNativeTiming(events, at);
  });

  it.each([
    ["Bedrock", [
      { contentBlockDelta: { delta: { audio: PRIVATE_TEXT } } }, { contentBlockDelta: { delta: { text: { value: PRIVATE_TEXT } } } },
      { contentBlockDelta: { delta: { reasoningContent: { text: [PRIVATE_TEXT] } } } },
      { contentBlockDelta: { delta: { toolUse: { input: { query: PRIVATE_TEXT } } } } },
      { contentBlockStart: { start: { toolUse: { name: { value: "lookup" } } } } }
    ], { contentBlockDelta: { delta: { text: PRIVATE_TEXT } } }],
    ["Gemini", [
      { candidates: [{ content: { parts: [{ inlineData: { data: PRIVATE_TEXT } }] } }] },
      { candidates: [{ content: { parts: [{ text: [PRIVATE_TEXT] }] } }] }
    ], { candidates: [{ content: { parts: [{ text: PRIVATE_TEXT }] } }] }],
    ["Cohere", [
      { type: "content-delta", delta: { message: { content: { audio: PRIVATE_TEXT } } } },
      { type: "content-delta", delta: { message: { content: { text: [PRIVATE_TEXT] } } } },
      { type: "tool-call-delta", delta: { message: { tool_calls: { function: { arguments: { query: PRIVATE_TEXT } } } } } }
    ], { type: "content-delta", delta: { message: { content: { text: PRIVATE_TEXT } } } }],
    ["Ollama", [
      { message: { audio: PRIVATE_TEXT }, done: false }, { message: { content: [{ text: PRIVATE_TEXT }] }, done: false },
      { message: { thinking: [PRIVATE_TEXT] }, done: false }
    ], { message: { content: PRIVATE_TEXT }, done: false }]
  ] satisfies Array<[string, JsonObject[], JsonObject]>)
  ("CONTROL: omits TTFT for unrecognized native %s even before later known output", async (_label, variants, output) => {
    for (const raw of variants) {
      const { events, rawReceipts } = await nativeRawTrace([{ at: 100, raw }, { at: 800, raw: output }]);
      expect(rawReceipts).toEqual([100, 800]);
      await expectNativeTiming(events, undefined);
    }
  });

  it("CONTROL: omits TTFT for Responses item-added refusal before slow callbacks", async () => {
    const { events, rawReceipts } = await nativeRawTrace([{ at: 100, raw: {
      type: "response.output_item.added", item: { type: "message", content: [{ type: "refusal", refusal: PRIVATE_TEXT }] }
    } }]);
    expect(rawReceipts).toEqual([100]);
    await expectNativeTiming(events, undefined);
  });

  it.each(["Bedrock", "Gemini", "Cohere", "Ollama"] as const)
  ("CONTROL: ignores inherited native %s fields and array entries", async provider => {
    const inheritedRead = vi.fn(() => { throw new Error("inherited native field read"); });
    const inherited = (key: string) => Object.create(Object.defineProperty({}, key, { get: inheritedRead }));
    const inheritedArray = () => Object.setPrototypeOf(new Array(1), Object.defineProperty(Object.create(Array.prototype), "0", { get: inheritedRead }));
    const payloads: Record<typeof provider, unknown[]> = {
      Bedrock: [
        inherited("contentBlockDelta"), { contentBlockDelta: inherited("delta") }, { contentBlockDelta: { delta: inherited("text") } },
        { contentBlockDelta: { delta: inherited("reasoningContent") } }, { contentBlockDelta: { delta: { reasoningContent: inherited("text") } } },
        { contentBlockDelta: { delta: inherited("toolUse") } }, { contentBlockDelta: { delta: { toolUse: inherited("input") } } },
        inherited("contentBlockStart"), { contentBlockStart: inherited("start") }, { contentBlockStart: { start: inherited("toolUse") } },
        { contentBlockStart: { start: { toolUse: inherited("name") } } }
      ],
      Gemini: [
        inherited("candidates"), { candidates: inheritedArray() }, { candidates: [inherited("content")] },
        { candidates: [{ content: inherited("parts") }] }, { candidates: [{ content: { parts: inheritedArray() } }] },
        { candidates: [{ content: { parts: [inherited("text")] } }] },
        { candidates: [{ content: { parts: [inherited("functionCall")] } }] },
        { candidates: [{ content: { parts: [{ functionCall: inherited("name") }] } }] }
      ],
      Cohere: [
        Object.assign(inherited("type"), { delta: { message: { content: { text: PRIVATE_TEXT } } } }),
        Object.assign(inherited("delta"), { type: "content-delta" }),
        { type: "content-delta", delta: inherited("message") }, { type: "content-delta", delta: { message: inherited("content") } },
        { type: "content-delta", delta: { message: { content: inherited("text") } } },
        { type: "content-delta", delta: { message: { content: inherited("thinking") } } },
        { type: "tool-call-start", delta: { message: inherited("tool_calls") } },
        { type: "tool-call-start", delta: { message: { tool_calls: inherited("function") } } },
        { type: "tool-call-start", delta: { message: { tool_calls: { function: inherited("name") } } } },
        { type: "tool-call-delta", delta: { message: { tool_calls: { function: inherited("arguments") } } } }
      ],
      Ollama: [
        Object.assign(inherited("message"), { done: false }), { message: inherited("content"), done: false },
        { message: inherited("thinking"), done: false }, { message: inherited("tool_calls"), done: false },
        { message: { tool_calls: inheritedArray() }, done: false }, { message: { tool_calls: [inherited("function")] }, done: false },
        { message: { tool_calls: [{ function: inherited("name") }] }, done: false }
      ]
    };
    // Separate calls prevent an earlier unknown payload from masking a later inherited-field regression.
    for (const raw of payloads[provider]) {
      const { events } = await nativeRawTrace([{ at: 100, raw }], false);
      await expectNativeTiming(events, undefined);
    }
    expect(inheritedRead).not.toHaveBeenCalled();
  });

  it.each(["normalized", "raw"] as const)("does not restore TTFT after unknown raw followed by empty events and %s output", async output => {
    const events = await run(streaming(async function* () {
      await delay(100); yield { kind: "model.stream.raw", raw: { vendor_output: PRIVATE_TEXT } };
      yield { kind: "model.stream.delta", content: "" };
      await delay(900);
      if (output === "raw") yield { kind: "model.stream.raw", raw: { choices: [{ delta: { content: PRIVATE_TEXT } }] } };
      yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    expect(Object.hasOwn(events.find(event => event.kind === "model.responded")!.data, "timeToFirstChunkMs")).toBe(false);
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(Object.hasOwn(attrs(chatOf(await exported(events, format))), ATTRIBUTE)).toBe(false);
    expect((await exportedMetrics(events)).some(item => item.name === METRIC)).toBe(false);
  });

  it("observes recognized raw output without a presentation callback and retains it after unknown raw", async () => {
    const model = streaming(async function* () {
      await delay(100); yield { kind: "model.stream.raw", raw: { choices: [{ delta: { reasoning_content: PRIVATE_TEXT } }] } };
      await delay(900); yield { kind: "model.stream.raw", raw: { vendor_output: PRIVATE_TEXT } };
      yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    });
    const trace = new InMemoryTraceSink();
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
    await createOmega({ providers: [model], agents: [assistant], trace }).run("private prompt");
    expect(trace.events.find(event => event.kind === "model.responded")!.data.timeToFirstChunkMs).toBe(100);
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(attrs(chatOf(await exported(trace.events, format)))[ATTRIBUTE]).toEqual({ doubleValue: 0.1 });
    expect((await exportedMetrics(trace.events)).find(item => item.name === METRIC)!.histogram.dataPoints)
      .toMatchObject([{ count: "1", sum: 0.1 }]);
  });

  it.each(["default", "nested"] as const)("preserves receipt time through %s buffered modelRouter replay", async mode => {
    const chunk: ModelStreamEvent = { kind: "model.stream.delta", content: PRIVATE_TEXT };
    const source = streaming(async function* () {
      await delay(100); yield chunk;
      await delay(1900); yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    });
    const inner = modelRouter({ id: "inner", providers: [source] });
    const model = mode === "nested" ? modelRouter({ id: "outer", providers: [inner] }) : inner;
    // Reusing a provider's event object on another call must not reuse an old receipt.
    for (let call = 0; call < 2; call++) {
      const origin = elapsed;
      const events = await run(model);
      expect(elapsed - origin).toBe(2050); // 2000 ms buffered completion, then the 50 ms callback.
      expect(events.find(event => event.kind === "model.responded")!.data.timeToFirstChunkMs).toBe(100);
      for (const format of ["OTLP", "Future AGI"] as const) {
        const spans = await exported(events, format);
        expect(attrs(chatOf(spans))[ATTRIBUTE]).toEqual({ doubleValue: 0.1 });
        expect(JSON.stringify(spans)).not.toContain(PRIVATE_TEXT);
        expect(JSON.stringify(spans)).not.toContain("receivedAt");
      }
      expect((await exportedMetrics(events)).find(item => item.name === METRIC)!.histogram.dataPoints)
        .toMatchObject([{ count: "1", sum: 0.1 }]);
    }
  });

  it.each([["native raw receipt", true], ["completed tool only", false]] as const)
  ("times Bedrock tool-only streams from %s without using completion time", async (_label, hasRawReceipt) => {
    // The whole tool call arrives only at stream end; only an earlier raw tool name can establish TTFT.
    let calls = 0;
    const model = streaming(async function* () {
      if (calls++ > 0) {
        yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
        return;
      }
      await delay(10); yield { kind: "model.stream.started" };
      await delay(90);
      if (hasRawReceipt) yield { kind: "model.stream.raw", raw: { contentBlockStart: { start: { toolUse: { toolUseId: "call-native", name: "lookup" } } } } };
      await delay(1900); yield { kind: "model.stream.tool_call", toolCall: { id: "call-native", name: "lookup", arguments: { value: "x" } } };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [{ id: "call-native", name: "lookup", arguments: { value: "x" } }] } };
    });
    const execute = vi.fn(() => "found");
    const lookup = tool({ name: "lookup", description: "Fixture.", inputSchema: { value: "string" }, execute });
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false, tools: [lookup] });
    const trace = new InMemoryTraceSink();
    const result = await createOmega({ providers: [model], agents: [assistant], trace }).run("private prompt");
    expect(result.content).toBe(PRIVATE_TEXT);
    expect(calls).toBe(2);
    expect(execute).toHaveBeenCalledTimes(1);
    const events = trace.events;
    expect(events.filter(event => event.kind === "model.responded")).toHaveLength(2);
    await expectNativeTiming(events, hasRawReceipt ? 100 : undefined);
  });

  it.each(["text", "tool call"] as const)("omits TTFT for Bedrock nonstreaming tool-turn fallback %s", async output => {
    const fakeFetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      await delay(2000);
      return Response.json({ output: { message: { role: "assistant", content: output === "text"
        ? [{ text: PRIVATE_TEXT }]
        : [{ toolUse: { toolUseId: "call-fixture", name: "lookup", input: {} } }] } },
        stopReason: output === "text" ? "end_turn" : "tool_use" });
    });
    const model = createBedrockProvider({ id: "fixture", model: "us.meta.llama3-3-70b-instruct-v1:0",
      apiKey: "fixture", region: "us-east-1", endpoint: "http://provider.invalid", env: {},
      streamingToolUse: false, fetch: fakeFetch });
    const lookup = tool({ name: "lookup", description: "Fixture.", inputSchema: {}, execute: () => "unused" });
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false, tools: [lookup] });
    const trace = new InMemoryTraceSink();
    const seen: ModelStreamEvent[] = [];
    await createOmega({ providers: [model], agents: [assistant], trace,
      middleware: [{ name: "answer-only", afterModel: () => ({ content: "answer" }) }]
    }).run("private prompt", { onModelStreamEvent: event => { seen.push(event); } });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(String(fakeFetch.mock.calls[0]![0])).toMatch(/\/converse$/);
    expect(JSON.parse(String(fakeFetch.mock.calls[0]![1]?.body))).toHaveProperty("toolConfig.tools");
    expect(seen.find(event => event.kind === (output === "text" ? "model.stream.delta" : "model.stream.tool_call"))?.metadata)
      .toMatchObject({ fallback: true });
    expect(Object.hasOwn(trace.events.find(event => event.kind === "model.responded")!.data, "timeToFirstChunkMs")).toBe(false);
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(Object.hasOwn(attrs(chatOf(await exported(trace.events, format))), ATTRIBUTE)).toBe(false);
    expect((await exportedMetrics(trace.events)).some(item => item.name === METRIC)).toBe(false);
  });

  it.each([
    ["Anthropic tool-use name", "anthropic", { type: "content_block_start", index: 0,
      content_block: { type: "tool_use", id: "call-fixture", name: "lookup", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }, []],
    ["Anthropic text", "anthropic", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: PRIVATE_TEXT } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " later" } },
      [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }]],
    ["Anthropic thinking", "anthropic", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: PRIVATE_TEXT } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " later" } },
      [{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }]],
    ["Responses function-call name", "responses", { type: "response.output_item.added", output_index: 0,
      item: { type: "function_call", id: "fc-fixture", call_id: "call-fixture", name: "lookup", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc-fixture", call_id: "call-fixture", output_index: 0, delta: "{}" }, []],
    ["Responses text", "responses", { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: PRIVATE_TEXT },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: " later" }, []],
    ["Responses reasoning text", "responses", { type: "response.reasoning_text.delta", item_id: "reasoning-fixture", delta: PRIVATE_TEXT },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "answer" }, []],
    ["Responses reasoning summary", "responses", { type: "response.reasoning_summary_text.delta", item_id: "reasoning-fixture", summary_index: 0, delta: PRIVATE_TEXT },
      { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "answer" }, []]
  ] satisfies Array<[string, string, JsonObject, JsonObject, JsonObject[]]>)
  ("times real %s at raw receipt before slow callbacks", async (_label, api, first, second, leading) => {
    const start: JsonObject = api === "anthropic"
      ? { type: "message_start", message: { id: "msg-fixture", model: "fixture", role: "assistant", content: [] } }
      : { type: "response.created", response: { id: "response-fixture", status: "in_progress" } };
    const terminal: JsonObject[] = api === "anthropic"
      ? [{ type: "content_block_stop", index: 0 }, { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }]
      : [{ type: "response.completed", response: { id: "response-fixture", status: "completed", output: [] } }];
    const frames = [start, ...leading].map(payload => ({ at: 0, payload })).concat(
      [{ at: 100, payload: first }, { at: 1000, payload: second }], terminal.map(payload => ({ at: 2000, payload })));
    const fakeFetch = vi.fn(async () => {
      let index = 0;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (index === frames.length) { controller.close(); return; }
          const { at, payload } = frames[index++]!;
          await delay(Math.max(0, at - elapsed));
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
        }
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
    });
    // Keep fake transport time demand-driven, without the deadline wrapper's body prefetch.
    const model = api === "anthropic"
      ? new AnthropicMessagesProvider({ id: "fixture", model: "fixture", baseUrl: "http://provider.invalid", authMode: "apiKey", token: () => "", timeoutMs: 0, fetch: fakeFetch })
      : new StructuredResponsesProvider({ id: "fixture", model: "fixture", baseUrl: "http://provider.invalid/v1", apiKey: "", timeoutMs: 0, fetch: fakeFetch });
    const trace = new InMemoryTraceSink();
    const rawReceipts: number[] = [];
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
    await createOmega({ providers: [model], agents: [assistant], trace,
      middleware: [{ name: "answer-only", afterModel: () => ({ content: "answer" }) }]
    }).run("private prompt", { onModelStreamEvent: async event => {
      if (event.kind === "model.stream.raw") { rawReceipts.push(elapsed); if (elapsed > 0) await delay(300); }
    } });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(rawReceipts).toContain(100);
    expect(rawReceipts).toContain(1000);
    const responses = trace.events.filter(event => event.kind === "model.responded");
    expect(responses).toHaveLength(1);
    expect(responses[0]!.data.timeToFirstChunkMs).toBe(100);
    for (const format of ["OTLP", "Future AGI"] as const) {
      const spans = await exported(trace.events, format);
      expect(attrs(chatOf(spans))[ATTRIBUTE]).toEqual({ doubleValue: 0.1 });
      expect(JSON.stringify(spans)).not.toContain(PRIVATE_TEXT);
    }
    const metric = (await exportedMetrics(trace.events)).find(item => item.name === METRIC)!;
    expect(metric.histogram.dataPoints).toHaveLength(1);
    expect(metric.histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.1 });
    expect(JSON.stringify(metric)).not.toContain(PRIVATE_TEXT);
  });

  it("CONTROL: ignores inherited Anthropic and Responses raw fields and empty output", async () => {
    const inherited = (key: string, _value: unknown) => Object.defineProperty({}, key, {
      get: () => { throw new Error(`inherited ${key} read`); }
    });
    const raw: unknown[] = [
      Object.assign(Object.create(inherited("type", "content_block_start")), { content_block: { type: "tool_use", name: "lookup" } }),
      Object.assign(Object.create(inherited("content_block", {})), { type: "content_block_start" }),
      { type: "content_block_start", content_block: Object.assign(Object.create(inherited("name", "lookup")), { type: "tool_use" }) },
      { type: "content_block_start", content_block: Object.assign(Object.create(inherited("type", "tool_use")), { name: "lookup" }) },
      Object.assign(Object.create(inherited("delta", {})), { type: "content_block_delta" }),
      { type: "content_block_delta", delta: Object.assign(Object.create(inherited("text", PRIVATE_TEXT)), { type: "text_delta" }) },
      { type: "content_block_delta", delta: Object.assign(Object.create(inherited("thinking", PRIVATE_TEXT)), { type: "thinking_delta" }) },
      { type: "content_block_delta", delta: Object.assign(Object.create(inherited("type", "text_delta")), { text: PRIVATE_TEXT }) },
      Object.assign(Object.create(inherited("item", {})), { type: "response.output_item.added" }),
      { type: "response.output_item.added", item: Object.assign(Object.create(inherited("name", "lookup")), { type: "function_call" }) },
      { type: "response.output_item.added", item: Object.assign(Object.create(inherited("type", "function_call")), { name: "lookup" }) },
      Object.assign(Object.create(inherited("delta", PRIVATE_TEXT)), { type: "response.output_text.delta" }),
      Object.assign(Object.create(inherited("delta", PRIVATE_TEXT)), { type: "response.reasoning_summary_text.delta" }),
      { type: "content_block_start", content_block: { type: "tool_use", name: "" } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "" } },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "" } },
      { type: "response.output_item.added", item: { type: "function_call", name: "" } },
      { type: "response.output_text.delta", delta: "" },
      { type: "response.reasoning_text.delta", delta: "" },
      { type: "response.reasoning_summary_text.delta", delta: "" }
    ];
    const events = await run(streaming(async function* () {
      for (const payload of raw) yield { kind: "model.stream.raw", raw: payload };
      await delay(125); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(attrs(chatOf(await exported(events, format)))[ATTRIBUTE]).toEqual({ doubleValue: 0.125 });
    expect((await exportedMetrics(events)).find(item => item.name === METRIC)!.histogram.dataPoints[0])
      .toMatchObject({ count: "1", sum: 0.125 });
  });

  it.each(["metadata", "fallback"] as const)("CONTROL: does not suppress output using inherited %s", async inherited => {
    const first: ModelStreamEvent = inherited === "metadata"
      ? Object.assign(Object.create({ metadata: { fallback: true } }), { kind: "model.stream.delta", content: PRIVATE_TEXT })
      : { kind: "model.stream.delta", content: PRIVATE_TEXT, metadata: Object.create({ fallback: true }) };
    const events = await run(streaming(async function* () {
      await delay(125); yield first;
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(attrs(chatOf(await exported(events, format)))[ATTRIBUTE]).toEqual({ doubleValue: 0.125 });
    expect((await exportedMetrics(events)).find(item => item.name === METRIC)!.histogram.dataPoints[0])
      .toMatchObject({ count: "1", sum: 0.125 });
  });

  it.each(["onModelResponse", "afterModel"] as const)("retains first-chunk timing once when %s rejects after collection", async hook => {
    const trace = new InMemoryTraceSink();
    const model = functionModel({ id: "fixture", stream: true, respond: async () => {
      await delay(125); return { content: PRIVATE_TEXT };
    } });
    const reject = vi.fn(async () => { await delay(200); throw new Error("post-stream failed"); });
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
    await expect(createOmega({ providers: [model], agents: [assistant], trace,
      ...(hook === "afterModel" ? { middleware: [{ name: "reject-response", afterModel: reject }] } : {})
    }).run("private prompt", hook === "onModelResponse" ? { onModelResponse: reject } : {})).rejects.toThrow("post-stream failed");
    expect(reject).toHaveBeenCalledTimes(1);
    expect(trace.events.filter(event => event.kind === "model.stream.completed")).toHaveLength(1);
    expect(trace.events.filter(event => event.kind === "model.responded")).toHaveLength(0);
    expect(trace.events.filter(event => event.kind === "run.failed")).toHaveLength(1);
    const failures = trace.events.filter(event => event.kind === "model.stream.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]!.data.timeToFirstChunkMs).toBe(125);
    for (const format of ["OTLP", "Future AGI"] as const) {
      const chat = chatOf(await exported(trace.events, format));
      expect(chat.status.code).toBe(2);
      expect(attrs(chat)[ATTRIBUTE]).toEqual({ doubleValue: 0.125 });
    }
    const metric = (await exportedMetrics(trace.events)).find(item => item.name === METRIC)!;
    expect(metric.histogram.dataPoints).toHaveLength(1);
    expect(metric.histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.125 });
    expect(metric.histogram.dataPoints[0]!.attributes.find(item => item.key === "error.type")).toBeDefined();
  });

  it("CONTROL: ignores inherited raw payload fields and array entries", async () => {
    const inheritedRead = vi.fn(() => { throw new Error("inherited raw array entry read"); });
    const inheritedChoices = Object.defineProperty(Object.create(Array.prototype), "0", { get: inheritedRead });
    const inheritedCalls = Object.defineProperty(Object.create(Array.prototype), "0", { get: inheritedRead });
    const raw: unknown[] = [
      Object.create({ choices: [{ delta: { reasoning_content: PRIVATE_TEXT } }] }),
      { choices: Object.setPrototypeOf(new Array(1), inheritedChoices) },
      { choices: [Object.create({ delta: { reasoning_content: PRIVATE_TEXT } })] },
      { choices: [{ delta: Object.create({ reasoning_content: PRIVATE_TEXT, content: PRIVATE_TEXT, refusal: PRIVATE_TEXT }) }] },
      { choices: [{ delta: Object.create({ tool_calls: [{ function: { name: "lookup" } }] }) }] },
      { choices: [{ delta: { tool_calls: Object.setPrototypeOf(new Array(1), inheritedCalls) } }] },
      { choices: [{ delta: { tool_calls: [Object.create({ function: { name: "lookup" } })] } }] },
      { choices: [{ delta: { tool_calls: [{ function: Object.create({ name: "lookup", arguments: "{}" }) }] } }] }
    ];
    const events = await run(streaming(async function* () {
      for (const payload of raw) { await delay(10); yield { kind: "model.stream.raw", raw: payload }; }
      await delay(10);
      yield Object.assign(Object.create({ raw: { choices: [{ delta: { content: PRIVATE_TEXT } }] } }), { kind: "model.stream.raw" }) as ModelStreamEvent;
      await delay(35); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    expect(inheritedRead).not.toHaveBeenCalled();
    // The last raw event has no own raw (only an inherited one): unknown, so the call omits TTFT rather than
    // timing the delayed normalized delta.
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(Object.hasOwn(attrs(chatOf(await exported(events, format))), ATTRIBUTE)).toBe(false);
    expect((await exportedMetrics(events)).some(item => item.name === METRIC)).toBe(false);
  });

  it("includes retry and backoff before the first chunk in the logical call", async () => {
    const events = await run(streaming(async function* () {
      await delay(100); yield { kind: "model.stream.failed", error: "retryable fixture failure" };
      await delay(200); yield { kind: "model.stream.retracted" };
      await delay(100); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    expect(events.filter(event => event.kind === "model.requested")).toHaveLength(1);
    expect(attrs(chatOf(await exported(events, "OTLP")))[ATTRIBUTE]).toEqual({ doubleValue: 0.4 });
    const metric = (await exportedMetrics(events)).find(item => item.name === METRIC)!;
    expect(metric.histogram.dataPoints).toHaveLength(1);
    expect(metric.histogram.dataPoints[0]).toMatchObject({ count: "1", sum: 0.4 });
  });

  it("starts refit TTFT at its own model.requested after a streamed context-overflow rejection", async () => {
    let calls = 0;
    const model = streaming(async function* () {
      const call = calls++;
      // Two completed tool turns give the overflow guard an old result it can replace with a receipt.
      if (call < 2) {
        yield { kind: "model.stream.completed", response: { content: "", toolCalls: [
          { id: `read-${call}`, name: "read_doc", arguments: {} }
        ] } };
        return;
      }
      if (call === 2) {
        await delay(2000);
        throw new ModelProviderHttpError("The input (7000 tokens) is longer than the model's context length (6000 tokens).", 400);
      }
      await delay(100); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    });
    const readDoc = tool({ name: "read_doc", description: "Read a fixture document.", inputSchema: {},
      execute: () => "document text ".repeat(1000) });
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Read two documents, then answer.",
      memory: false, tools: [readDoc] });
    const trace = new InMemoryTraceSink();
    const result = await createOmega({ providers: [model], agents: [assistant], trace }).run("private prompt");
    expect(result.content).toBe(PRIVATE_TEXT);
    expect(calls).toBe(4);
    const failures = trace.events.filter(event => event.kind === "model.stream.failed");
    expect(failures).toHaveLength(1);
    expect(Object.hasOwn(failures[0]!.data, "timeToFirstChunkMs")).toBe(false);
    const turn = failures[0]!.data.turn;
    const requests = trace.events.filter(event => event.kind === "model.requested" && event.data.turn === turn);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.data.refit).toBeUndefined();
    expect(requests[1]!.data.refit).toBe("context_overflow");
    expect(Date.parse(requests[1]!.timestamp) - Date.parse(requests[0]!.timestamp)).toBe(2000);
    expect(Number(requests[1]!.data.approximateRequestCharacters)).toBeLessThan(Number(requests[0]!.data.approximateRequestCharacters));
    expect(trace.events.find(event => event.kind === "model.responded" && event.data.turn === turn)!.data.timeToFirstChunkMs).toBe(100);
    for (const format of ["OTLP", "Future AGI"] as const) {
      const chats = (await exported(trace.events, format)).filter(span => span.name.startsWith("chat "));
      expect(chats).toHaveLength(4);
      const [rejected, refit] = chats.slice(-2);
      expect(rejected!.status.code).toBe(2);
      expect(Object.hasOwn(attrs(rejected!), ATTRIBUTE)).toBe(false);
      expect(refit!.status.code).toBe(1);
      expect(attrs(refit!)["omega.turn"]).toEqual({ intValue: String(turn) });
      expect(attrs(refit!)[ATTRIBUTE]).toEqual({ doubleValue: 0.1 });
      expect(JSON.stringify(chats)).not.toContain(PRIVATE_TEXT);
    }
    expect((await exportedMetrics(trace.events)).find(item => item.name === METRIC)!.histogram.dataPoints)
      .toMatchObject([{ count: "1", sum: 0.1 }]);
  });

  it("retains a first chunk on a failed stream in both exporters and the metric", async () => {
    const events = await run(streaming(async function* () {
      await delay(125); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      await delay(100); throw new Error("fixture stream failure");
    }), "auto", true);
    const failed = events.find(event => event.kind === "model.stream.failed")!;
    expect(Object.hasOwn(failed.data, "timeToFirstChunkMs")).toBe(true);
    expect(failed.data.timeToFirstChunkMs).toBeCloseTo(125, 6);
    for (const format of ["OTLP", "Future AGI"] as const) {
      const chat = chatOf(await exported(events, format));
      expect(chat.status.code).toBe(2);
      expect(attrs(chat)[ATTRIBUTE]).toEqual({ doubleValue: 0.125 });
    }
    const point = (await exportedMetrics(events)).find(item => item.name === METRIC)!.histogram.dataPoints[0]!;
    expect(point).toMatchObject({ count: "1", sum: 0.125 });
    expect(point.attributes.find(item => item.key === "error.type")).toBeDefined();
  });

  it("retains first-chunk timing when the presentation callback fails", async () => {
    const trace = new InMemoryTraceSink();
    const model = functionModel({ id: "fixture", stream: true, respond: async () => {
      await delay(125); return { content: PRIVATE_TEXT };
    } });
    const assistant = agent({ id: "ttft", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
    await expect(createOmega({ providers: [model], agents: [assistant], trace }).run("private prompt", {
      onModelStreamEvent: event => { if (event.kind === "model.stream.delta") throw new Error("presentation failed"); }
    })).rejects.toThrow("presentation failed");
    for (const format of ["OTLP", "Future AGI"] as const) {
      const chat = chatOf(await exported(trace.events, format));
      expect(chat.status.code).toBe(2);
      expect(attrs(chat)[ATTRIBUTE]).toEqual({ doubleValue: 0.125 });
    }
    expect((await exportedMetrics(trace.events)).find(item => item.name === METRIC)!.histogram.dataPoints[0])
      .toMatchObject({ count: "1", sum: 0.125 });
  });

  it("aggregates only streaming calls with output in a mixed call sequence", async () => {
    const stream = functionModel({ id: "fixture", stream: true, respond: async () => { await delay(75); return PRIVATE_TEXT; } });
    const plain = functionModel({ id: "fixture", respond: () => PRIVATE_TEXT });
    const empty = streaming(async function* () { yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } }; });
    const events = [...await run(stream), ...await run(plain), ...await run(empty), ...await run(stream)];
    const metric = (await exportedMetrics(events)).find(item => item.name === METRIC)!;
    expect(metric.histogram.dataPoints).toHaveLength(1);
    expect(metric.histogram.dataPoints[0]).toMatchObject({ count: "2", sum: 0.15 });
  });

  it("records one histogram observation per streaming call with the explicit boundaries", async () => {
    const events = await run(functionModel({ id: "fixture", stream: true, respond: async () => {
      await delay(125); return { content: PRIVATE_TEXT };
    } }));
    const metrics = await exportedMetrics(events);
    const metric = metrics.find(item => item.name === METRIC)!;
    expect(metric).toMatchObject({ unit: "s", histogram: { aggregationTemporality: 2 } });
    expect(metric.histogram.dataPoints).toHaveLength(1);
    const point = metric.histogram.dataPoints[0]!;
    expect(point).toMatchObject({ count: "1", sum: 0.125, explicitBounds: BOUNDS });
    expect(point.bucketCounts).toEqual(BOUNDS.map((_, index) => index === 4 ? "1" : "0").concat("0"));
    expect(point.attributes).toEqual(metrics.find(item => item.name === "gen_ai.client.operation.duration")!.histogram.dataPoints[0]!.attributes);
    expect(JSON.stringify(metrics)).not.toContain(PRIVATE_TEXT);
  });

  it("ignores inherited stream content and tool fields until an own output arrives", async () => {
    const events = await run(streaming(async function* () {
      await delay(10);
      yield Object.assign(Object.create({ content: "inherited text" }) as ModelStreamEvent, { kind: "model.stream.delta" });
      await delay(10);
      yield { kind: "model.stream.reasoning", content: [Object.create({ type: "text", text: "inherited reasoning" })] };
      await delay(10);
      yield { kind: "model.stream.tool_call_delta", toolCallDelta: Object.assign(Object.create({ name: "inherited", argumentsDelta: "{}" }), { index: 0 }) };
      await delay(10);
      yield Object.create({ kind: "model.stream.reasoning", content: "inherited event" }) as ModelStreamEvent;
      await delay(10); yield { kind: "model.stream.delta", content: PRIVATE_TEXT };
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }));
    // One inherited delta still reaches the existing presentation callback, costing 50 ms.
    expect(attrs(chatOf(await exported(events, "OTLP")))[ATTRIBUTE]).toEqual({ doubleValue: 0.1 });
  });

  it.each([0, 0.5, 1000])("encodes an own finite duration of %s ms as a double in both exporters", async value => {
    const events = recorded({ turn: 0, timeToFirstChunkMs: value });
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(attrs(chatOf(await exported(events, format)))[ATTRIBUTE]).toEqual({ doubleValue: value / 1000 });
    expect((await exportedMetrics(events)).find(item => item.name === METRIC)!.histogram.dataPoints[0])
      .toMatchObject({ count: "1", sum: value / 1000 });
  });

  it.each(["non-streaming", "streaming off", "no output"] as const)("CONTROL: omits first-chunk telemetry for %s", async mode => {
    const model = mode === "no output" ? streaming(async function* () {
      yield { kind: "model.stream.started" };
      yield { kind: "model.stream.delta", content: "" };
      yield { kind: "model.stream.raw", raw: { usage: { output_tokens: 0 } } };
      // A terminal response is not evidence that a streaming chunk was received.
      yield { kind: "model.stream.completed", response: { content: PRIVATE_TEXT } };
    }) : functionModel({ id: "fixture", stream: mode === "streaming off", respond: () => ({ content: PRIVATE_TEXT }) });
    // An explicit empty delta wins over terminal content in collection, so the runtime correctly rejects it.
    const events = await run(model, mode === "streaming off" ? "off" : "auto",
      mode === "no output" ? "no user-visible content" : false);
    if (mode === "no output") expect(events.filter(event => event.kind === "run.failed")).toHaveLength(1);
    expect(Object.hasOwn(events.find(event => event.kind === "model.responded")!.data, "timeToFirstChunkMs")).toBe(false);
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(Object.hasOwn(attrs(chatOf(await exported(events, format))), ATTRIBUTE)).toBe(false);
    expect((await exportedMetrics(events)).some(item => item.name === METRIC)).toBe(false);
  });

  it("CONTROL: rejects invalid, inherited and prototype-polluted recorded durations", async () => {
    const data = [NaN, Infinity, -1, "125", null].map(value => ({ turn: 0, timeToFirstChunkMs: value }));
    data.push(Object.assign(Object.create({ timeToFirstChunkMs: 125 }), { turn: 0 }));
    for (const value of data) {
      const events = recorded(value);
      for (const format of ["OTLP", "Future AGI"] as const)
        expect(Object.hasOwn(attrs(chatOf(await exported(events, format))), ATTRIBUTE)).toBe(false);
      expect((await exportedMetrics(events)).some(item => item.name === METRIC)).toBe(false);
    }
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "timeToFirstChunkMs");
    try {
      Object.defineProperty(Object.prototype, "timeToFirstChunkMs", { configurable: true, value: 125 });
      const events = recorded({ turn: 0 });
      for (const format of ["OTLP", "Future AGI"] as const)
        expect(Object.hasOwn(attrs(chatOf(await exported(events, format))), ATTRIBUTE)).toBe(false);
      expect((await exportedMetrics(events)).some(item => item.name === METRIC)).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, "timeToFirstChunkMs", descriptor);
      else Reflect.deleteProperty(Object.prototype, "timeToFirstChunkMs");
    }
  });

  it("CONTROL: does not take timing from inherited response event data", async () => {
    const events = recorded({ turn: 0, timeToFirstChunkMs: 125 });
    const { data, ...response } = events[2]!;
    events[2] = Object.assign(Object.create({ data }), response) as TraceEvent;
    for (const format of ["OTLP", "Future AGI"] as const)
      expect(Object.hasOwn(attrs(chatOf(await exported(events, format))), ATTRIBUTE)).toBe(false);
    expect((await exportedMetrics(events)).some(item => item.name === METRIC)).toBe(false);
  });

  it("CONTROL: does not accept first-chunk attributes injected into unrelated point events", async () => {
    const events = recorded({ turn: 0 });
    events.splice(3, 0, { id: "point", kind: "learning.captured", traceId: "trace", runId: "run",
      timestamp: new Date(EPOCH + 1500).toISOString(), data: { [ATTRIBUTE]: 0.125, timeToFirstChunkMs: 125 } });
    for (const format of ["OTLP", "Future AGI"] as const) {
      const spans = await exported(events, format);
      for (const span of spans) expect(Object.hasOwn(attrs(span), ATTRIBUTE)).toBe(false);
    }
  });
});
