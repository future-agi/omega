import { describe, expect, it } from "vitest";
import { agent, createOmega, modelRouter } from "./framework.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { OtelEgressSink } from "./otel-egress.js";
import type { OtlpSpan } from "./otel-export.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, ModelProvider, ModelUsage, TraceEvent } from "./types.js";

const PRICED = "openai:gpt-4.1";
const CACHED = "anthropic:claude-sonnet-4-6";
const UNPRICED = "fixture:unpriced";
const COST = "omega.usage.cost_usd";
const COMPLETE = "omega.usage.cost_complete";
const USAGE = { inputTokens: 1_000, outputTokens: 250, totalTokens: 1_250 };
const CACHE_USAGE = { inputTokens: 1_000, outputTokens: 200, cacheReadInputTokens: 600, cacheWriteInputTokens: 200 };
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));
const chatsOf = (spans: OtlpSpan[]) => spans.filter((span) => span.name.startsWith("chat "));
const rootOf = (spans: OtlpSpan[]) => spans.find((span) => span.name.startsWith("invoke_agent "))!;
function costOf(span: OtlpSpan): number | undefined {
  const value = attrs(span)[COST];
  return value && "doubleValue" in value ? value.doubleValue : value && "intValue" in value ? Number(value.intValue) : undefined;
}

function capture() {
  const bodies: string[] = [];
  const sink = new OtelEgressSink({
    endpoint: "http://127.0.0.1:4318", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); }
  });
  return { sink, bodies };
}

async function exportResponse(providerId: string, usage?: ModelUsage) {
  const { sink, bodies } = capture();
  try {
    const model = functionModel({ id: providerId, respond: () => ({ content: "done", ...(usage === undefined ? {} : { usage }) }) });
    const assistant = agent({ id: "cost-fixture", name: "Cost fixture", model: model.id, instructions: "Answer.", memory: false });
    await createOmega({ providers: [model], agents: [assistant], trace: sink }).run("hello");
    await sink.flush();
    return bodies.flatMap(spansOf);
  } finally { sink.close(); }
}

async function exportNestedResponse(innerId: string, leafId: string) {
  const { sink, bodies } = capture();
  const events: TraceEvent[] = [];
  try {
    const leaf = functionModel({ id: leafId, respond: () => ({ content: "done", usage: USAGE }) });
    const inner = modelRouter({ id: innerId, providers: [leaf] });
    const outer = modelRouter({ id: "fixture:outer-router", providers: [inner] });
    const assistant = agent({ id: "nested-cost", name: "Nested cost", model: outer.id, instructions: "Answer.", memory: false });
    await createOmega({ providers: [outer], agents: [assistant], trace: {
      record(entry) { events.push(entry); sink.record(entry); }
    } }).run("hello");
    await sink.flush();
    return { spans: bodies.flatMap(spansOf), events };
  } finally { sink.close(); }
}

function event(id: string, kind: TraceEvent["kind"], data: JsonObject = {}, runId = "run-cost"): TraceEvent {
  return { id: `${runId}-${id}`, kind, data, runId, traceId: "trace-cost", timestamp: "2026-01-01T00:00:00.000Z" };
}

function runEvents(calls: Array<{ providerId: string; usage?: JsonObject; route?: string }>, runId = "run-cost"): TraceEvent[] {
  return [
    event("start", "run.started", { agentId: "cost-fixture" }, runId),
    ...calls.flatMap(({ providerId, usage, route }, turn) => [
      event(`request-${turn}`, "model.requested", { providerId, model: providerId, turn }, runId),
      event(`response-${turn}`, "model.responded", {
        turn, ...(usage === undefined ? {} : { usage }), ...(route === undefined ? {} : { modelRouter: { providerId: route } })
      }, runId)
    ]),
    event("end", "run.finished", {}, runId)
  ];
}

async function exportEvents(events: TraceEvent[]) {
  const { sink, bodies } = capture();
  try {
    for (const entry of events) sink.record(entry);
    await sink.flush();
    return bodies.flatMap(spansOf);
  } finally { sink.close(); }
}

describe("exported GenAI call and run costs", () => {
  it("exports the exact list-price cost on a runtime chat and its root", async () => {
    // gpt-4.1: 1,000 input at $2/M + 250 output at $8/M = $0.004.
    const spans = await exportResponse(PRICED, USAGE);
    expect(chatsOf(spans)).toHaveLength(1);
    expect(attrs(chatsOf(spans)[0]!)[COST]).toEqual({ doubleValue: 0.004 });
    expect(attrs(rootOf(spans))).toMatchObject({ [COST]: { doubleValue: 0.004 }, [COMPLETE]: { boolValue: true } });
  });

  it("reconciles runtime input-plus-total usage before pricing", async () => {
    const spans = await exportResponse(PRICED, { inputTokens: 1_000, totalTokens: 1_250 });
    expect(costOf(chatsOf(spans)[0]!)).toBe(0.004);
    expect(costOf(rootOf(spans))).toBe(0.004);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
  });

  it("reconciles output-plus-total usage including reasoning exactly once", async () => {
    const spans = await exportResponse(PRICED, { outputTokens: 100, reasoningTokens: 150, totalTokens: 1_250 });
    expect(costOf(chatsOf(spans)[0]!)).toBe(0.004);
    expect(costOf(rootOf(spans))).toBe(0.004);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
  });

  it("reconciles input-plus-total usage while preserving cache rates and reasoning", async () => {
    const spans = await exportResponse(CACHED, {
      inputTokens: 1_000, totalTokens: 1_250, reasoningTokens: 50, cacheReadInputTokens: 600, cacheWriteInputTokens: 200
    });
    expect(costOf(chatsOf(spans)[0]!)).toBeCloseTo(0.00528, 15);
    expect(costOf(rootOf(spans))).toBeCloseTo(0.00528, 15);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
  });

  it("omits total-only runtime cost and marks the root incomplete", async () => {
    const spans = await exportResponse(PRICED, { totalTokens: 1_250 });
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
    expect(costOf(rootOf(spans))).toBe(0);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: false });
  });

  it.each<[string, ModelUsage]>([
    ["input-only", { inputTokens: 1_000 }],
    ["output-only", { outputTokens: 250 }],
    ["reasoning-only", { reasoningTokens: 250 }],
    ["cache-only", { cacheReadInputTokens: 600 }]
  ])("does not price unknown token dimensions as zero (%s)", async (_name, usage) => {
    const spans = await exportResponse(PRICED, usage);
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: false });
  });

  it("does not mark unexplained total tokens as a complete cost", async () => {
    const spans = await exportResponse(PRICED, { inputTokens: 1_000, outputTokens: 250, totalTokens: 1_500 });
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: false });
  });

  it("sums multiple priced calls without charging tools or another run", async () => {
    const spans = await exportEvents([
      ...runEvents([{ providerId: PRICED, usage: USAGE }, { providerId: PRICED, usage: { inputTokens: 2_000, outputTokens: 500 } }], "first"),
      ...runEvents([{ providerId: PRICED, usage: USAGE }], "second"),
      event("tool", "tool.started", { name: "fixture", callId: "call" }, "first"),
      event("tool-end", "tool.finished", { name: "fixture", callId: "call", ok: true }, "first")
    ]);
    const first = spans.filter((span) => JSON.stringify(attrs(span)["omega.run.id"]) === JSON.stringify({ stringValue: "first" }));
    const second = spans.filter((span) => JSON.stringify(attrs(span)["omega.run.id"]) === JSON.stringify({ stringValue: "second" }));
    expect(chatsOf(first).map(costOf)).toEqual([0.004, 0.008]);
    expect(costOf(rootOf(first))).toBe(0.012);
    expect(costOf(rootOf(second))).toBe(0.004);
    expect(attrs(rootOf(first))[COMPLETE]).toEqual({ boolValue: true });
    expect(Object.hasOwn(attrs(first.find((span) => span.name === "execute_tool fixture")!), COST)).toBe(false);
  });

  it("prices recorded cache reads and writes at their own list rates", async () => {
    // Sonnet 4.6: 200 uncached * $3/M + 600 reads * $0.30/M + 200 writes * $3.75/M + 200 output * $15/M.
    const spans = await exportEvents(runEvents([{ providerId: CACHED, usage: CACHE_USAGE }]));
    expect(costOf(chatsOf(spans)[0]!)).toBeCloseTo(0.00453, 15);
    expect(costOf(rootOf(spans))).toBe(costOf(chatsOf(spans)[0]!));
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
  });

  it("preserves runtime cache usage through to exported call and root costs", async () => {
    const spans = await exportResponse(CACHED, CACHE_USAGE);
    expect(costOf(chatsOf(spans)[0]!)).toBeCloseTo(0.00453, 15);
    expect(costOf(rootOf(spans))).toBeCloseTo(0.00453, 15);
  });

  it("reuses the spend arithmetic for reasoning tokens", async () => {
    const spans = await exportResponse(PRICED, { inputTokens: 1_000, outputTokens: 100, reasoningTokens: 150 });
    expect(costOf(chatsOf(spans)[0]!)).toBe(0.004);
    expect(costOf(rootOf(spans))).toBe(0.004);
  });

  it("caps overlapping cache counts at the input count using the spend arithmetic", async () => {
    const spans = await exportEvents(runEvents([{ providerId: CACHED, usage: {
      inputTokens: 100, outputTokens: 0, cacheReadInputTokens: 500, cacheWriteInputTokens: 100
    } }]));
    expect(costOf(chatsOf(spans)[0]!)).toBeCloseTo(0.000375, 15);
  });

  it("omits unpriced chat cost and marks its runtime root incomplete", async () => {
    const spans = await exportResponse(UNPRICED, USAGE);
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
    expect(costOf(rootOf(spans))).toBe(0);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: false });
  });

  it("keeps the priced subtotal when a run also has an unpriced call", async () => {
    const spans = await exportEvents(runEvents([
      { providerId: PRICED, usage: USAGE }, { providerId: UNPRICED, usage: USAGE }, { providerId: PRICED }
    ]));
    expect(chatsOf(spans).map(costOf)).toEqual([0.004, undefined, undefined]);
    expect(costOf(rootOf(spans))).toBe(0.004);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: false });
  });

  it("prices the selected router provider rather than the routing alias", async () => {
    const spans = await exportEvents(runEvents([{ providerId: "fixture:router", route: PRICED, usage: USAGE }]));
    expect(costOf(chatsOf(spans)[0]!)).toBe(0.004);
    expect(costOf(rootOf(spans))).toBe(0.004);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
  });

  it("prices the physical leaf behind a differently priced nested-router alias", async () => {
    const { spans, events } = await exportNestedResponse(PRICED, CACHED);
    expect(costOf(chatsOf(spans)[0]!)).toBeCloseTo(0.00675, 15);
    expect(costOf(rootOf(spans))).toBeCloseTo(0.00675, 15);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
    expect(attrs(chatsOf(spans)[0]!)).toMatchObject({
      "gen_ai.provider.name": { stringValue: "anthropic" },
      "gen_ai.response.model": { stringValue: "claude-sonnet-4-6" },
      "omega.model.selected_provider_id": { stringValue: CACHED },
      "omega.model.router.id": { stringValue: "fixture:outer-router" }
    });
    expect(events.find((entry) => entry.kind === "model.responded")?.data).toMatchObject({
      selectedProviderId: CACHED,
      modelRouter: { routerId: "fixture:outer-router", providerId: PRICED, candidateProviderIds: [PRICED] }
    });
  });

  it("prices a known physical leaf behind an unpriced nested-router alias", async () => {
    const { spans } = await exportNestedResponse(UNPRICED, CACHED);
    expect(costOf(chatsOf(spans)[0]!)).toBeCloseTo(0.00675, 15);
    expect(costOf(rootOf(spans))).toBeCloseTo(0.00675, 15);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
  });

  it("does not price a nested unpriced leaf using its priced router alias", async () => {
    const { spans } = await exportNestedResponse(PRICED, UNPRICED);
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
    expect(costOf(rootOf(spans))).toBe(0);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: false });
  });

  it("does not fall back to a priced alias when the selected provider is unpriced", async () => {
    const spans = await exportEvents(runEvents([{ providerId: PRICED, route: UNPRICED, usage: USAGE }]));
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: false });
  });

  it("distinguishes explicitly reported zero usage from absent usage", async () => {
    const spans = await exportResponse(PRICED, { inputTokens: 0, outputTokens: 0 });
    expect(costOf(chatsOf(spans)[0]!)).toBe(0);
    expect(costOf(rootOf(spans))).toBe(0);
    expect(attrs(rootOf(spans))[COMPLETE]).toEqual({ boolValue: true });
  });

  it("CONTROL: omits chat cost when a priced runtime call has no usage", async () => {
    const spans = await exportResponse(PRICED);
    expect(chatsOf(spans)).toHaveLength(1);
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
  });

  it("CONTROL: preserves unpriced token counts without inventing a GenAI cost key", async () => {
    const spans = await exportResponse(UNPRICED, USAGE);
    expect(attrs(chatsOf(spans)[0]!)).toMatchObject({
      "gen_ai.usage.input_tokens": { intValue: "1000" }, "gen_ai.usage.output_tokens": { intValue: "250" }
    });
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
    for (const span of spans) expect(Object.keys(attrs(span)).some((key) => key.startsWith("gen_ai.") && key.includes("cost"))).toBe(false);
  });

  it("CONTROL: never derives a call cost from a run terminal usage aggregate", async () => {
    const spans = await exportEvents([
      event("start", "run.started"), event("request", "model.requested", { providerId: PRICED, turn: 0 }),
      event("end", "run.failed", { usage: USAGE })
    ]);
    expect(chatsOf(spans)).toHaveLength(1);
    expect(Object.hasOwn(attrs(chatsOf(spans)[0]!), COST)).toBe(false);
  });

  it("CONTROL: ignores cost-shaped point payload attributes", async () => {
    const spans = await exportEvents([
      ...runEvents([]), event("point", "memory.recalled", { [COST]: 999, [COMPLETE]: false })
    ]);
    const point = spans.find((span) => span.name === "memory.recalled")!;
    expect(Object.hasOwn(attrs(point), COST)).toBe(false);
    expect(Object.hasOwn(attrs(point), COMPLETE)).toBe(false);
  });

  it("allows both Omega cost attributes through OTLP egress", () => {
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(COST)).toBe(true);
    expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(COMPLETE)).toBe(true);
  });
});

// Read from the vendors' price pages: gpt-5.4 at $2.50 in and $15 out, twice that on the priority tier, and $5 and $22.50
// above 272,000 input tokens; Claude Opus 4.8 at $5 and $25, twice that in fast mode.
describe("a call billed above the list price", () => {
  const GPT = "openai:gpt-5.4";
  const SHORT = { inputTokens: 100_000, outputTokens: 1_000 };
  const LONG = { inputTokens: 300_000, outputTokens: 1_000 };
  async function served(id: string, usage: ModelUsage, raw: object | undefined, metadata?: JsonObject) {
    const { sink, bodies } = capture();
    try {
      const model: ModelProvider = {
        id, supports: ["text"],
        generate: async () => ({ content: "done", usage, ...(raw === undefined ? {} : { raw }), ...(metadata === undefined ? {} : { metadata }) })
      };
      const assistant = agent({ id: "tier-cost", name: "Tier cost", model: id, instructions: "Answer.", memory: false });
      await createOmega({ providers: [model], agents: [assistant], trace: sink }).run("hello");
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      return [costOf(chatsOf(spans)[0]!), costOf(rootOf(spans))];
    } finally { sink.close(); }
  }

  it.each<[string, string, ModelUsage, object | undefined, JsonObject | undefined, number]>([
    ["the priority tier", GPT, SHORT, { service_tier: "priority" }, undefined, 0.53],
    ["the priority tier behind a router", GPT, SHORT, { providerRaw: { service_tier: "priority" } }, undefined, 0.53],
    ["the priority tier when the answer's raw was taken out", GPT, SHORT, undefined, { serviceTier: "priority" }, 0.53],
    ["the default tier", GPT, SHORT, { service_tier: "default" }, undefined, 0.265],
    ["a long prompt", GPT, LONG, { service_tier: "default" }, undefined, 1.5225],
    ["a long prompt on the priority tier", GPT, LONG, { service_tier: "priority" }, undefined, 3.045],
    ["Claude's fast mode", "anthropic:claude-opus-4-8", SHORT, { usage: { speed: "fast" } }, undefined, 1.05],
    ["a tier name that is not one", GPT, SHORT, { service_tier: "two words" }, undefined, 0.265]
  ])("prices %s on the chat and its run root", async (_name, id, usage, raw, metadata, usd) => {
    const [chat, root] = await served(id, usage, raw, metadata);
    expect(chat).toBeCloseTo(usd, 9);
    expect(root).toBeCloseTo(usd, 9);
  });

  it("prices a call by its own prompt, never by the run's sum", async () => {
    // Three calls of 100,000 input tokens are 300,000 together, and none is a long prompt.
    const spans = await exportEvents(runEvents([1, 2, 3].map(() => ({ providerId: GPT, usage: SHORT }))));
    expect(costOf(rootOf(spans))).toBeCloseTo(3 * 0.265, 9);
  });

  it("prices a stream that broke off at the tier it asked for, and an answer at the tier that served it", async () => {
    const calls = (kind: TraceEvent["kind"], data: JsonObject) => [
      event("start", "run.started", { agentId: "cost-fixture" }),
      event("request-0", "model.requested", { providerId: GPT, model: GPT, turn: 0, appliedDefaults: { serviceTier: "priority" } }),
      event("response-0", kind, { turn: 0, usage: SHORT, ...data }),
      event("end", "run.finished")
    ];
    expect(costOf(chatsOf(await exportEvents(calls("model.stream.failed", {})))[0]!)).toBeCloseTo(0.53, 9);
    expect(costOf(chatsOf(await exportEvents(calls("model.responded", { serviceTier: "default" })))[0]!)).toBeCloseTo(0.265, 9);
  });
});
