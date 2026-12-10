import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { normalizeModelUsage } from "./models.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { OtelEgressSink } from "./otel-egress.js";
import type { OtlpSpan } from "./otel-export.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, TraceEvent } from "./types.js";

const DETAILS = [
  ["cacheReadInputTokens", "gen_ai.usage.cache_read.input_tokens", 60],
  ["cacheWriteInputTokens", "gen_ai.usage.cache_write.input_tokens", 20],
  ["reasoningTokens", "gen_ai.usage.reasoning.output_tokens", 5]
] as const;
const OLD_CACHE_KEY = "gen_ai.usage.cache_creation.input_tokens";
const TOTALS = { inputTokens: 100, outputTokens: 25, totalTokens: 125 };
const COUNTS = { cacheReadInputTokens: 60, cacheWriteInputTokens: 20, reasoningTokens: 5 };
const DETAILED_USAGE = { ...TOTALS, ...COUNTS, totalTokens: 130 };
const CONTENT = "private usage detail fixture content";
type Format = "OTLP" | "Future AGI";
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));
function chatOf(spans: OtlpSpan[]): OtlpSpan {
  const chats = spans.filter((span) => span.name.startsWith("chat "));
  expect(chats).toHaveLength(1);
  return chats[0]!;
}

function capture() {
  const bodies: string[] = [];
  const sink = new OtelEgressSink({
    endpoint: "http://127.0.0.1:4318", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); }
  });
  return { sink, bodies };
}

function event(id: string, kind: TraceEvent["kind"], data: JsonObject = {}): TraceEvent {
  return { id, kind, data, runId: "run-usage-detail", traceId: "trace-usage-detail", timestamp: "2026-01-01T00:00:00.000Z" };
}

function chatEvents(response: JsonObject = {}): TraceEvent[] {
  return [
    event("start", "run.started", { agentId: "fixture" }),
    event("request", "model.requested", { model: "fixture", turn: 0, prompt: CONTENT }),
    event("response", "model.responded", { turn: 0, content: CONTENT, ...response }),
    event("end", "run.finished")
  ];
}

async function exportEvents(format: Format, events: TraceEvent[]): Promise<OtlpSpan[]> {
  if (format === "Future AGI") {
    return encodeFutureAgiTrace(events, { captureContent: false }).flatMap(({ body }) => spansOf(body));
  }
  const { sink, bodies } = capture();
  try {
    for (const entry of events) sink.record(entry);
    await sink.flush();
    return bodies.flatMap(spansOf);
  } finally { sink.close(); }
}

function expectDetailsAbsent(span: OtlpSpan): void {
  const attributes = attrs(span);
  for (const [, key] of DETAILS) expect(Object.hasOwn(attributes, key), key).toBe(false);
  expect(Object.hasOwn(attributes, OLD_CACHE_KEY)).toBe(false);
}

async function withPrototypeValues(values: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  const previous = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
  try {
    for (const [key, value] of Object.entries(values)) {
      Object.defineProperty(Object.prototype, key, { value, writable: true, configurable: true });
    }
    await run();
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, descriptor);
    }
  }
}

describe.each(["OTLP", "Future AGI"] as const)("GenAI usage details via %s", (format) => {
  it("exports cache read, cache write and reasoning counts as integer chat attributes", async () => {
    const spans = await exportEvents(format, chatEvents({ usage: { ...DETAILED_USAGE } }));
    const chat = chatOf(spans);
    for (const [, key, value] of DETAILS) expect(attrs(chat)[key], key).toEqual({ intValue: String(value) });
    expect(Object.hasOwn(attrs(chat), OLD_CACHE_KEY)).toBe(false);
    for (const span of spans.filter((candidate) => candidate !== chat)) expectDetailsAbsent(span);
    expect(JSON.stringify(spans)).not.toContain(CONTENT);
  });

  it("exports each detail independently with reasoning-inclusive output counts", async () => {
    for (const [field, key, value] of DETAILS) {
      const reasoning = field === "reasoningTokens" ? value : 0;
      const usage = { ...TOTALS, [field]: value, totalTokens: TOTALS.totalTokens + reasoning };
      const chat = chatOf(await exportEvents(format, chatEvents({ usage })));
      expect(attrs(chat)).toMatchObject({
        [key]: { intValue: String(value) },
        "gen_ai.usage.input_tokens": { intValue: "100" },
        "gen_ai.usage.output_tokens": { intValue: String(TOTALS.outputTokens + reasoning) },
        "gen_ai.usage.total_tokens": { intValue: String(usage.totalTokens) }
      });
      for (const [, other] of DETAILS) if (other !== key) expect(Object.hasOwn(attrs(chat), other)).toBe(false);
    }
  });

  it.each([
    ["mixed", 13, 5],
    ["all-reasoning", 8, 0]
  ] as const)("exports %s native completion usage with reasoning-inclusive output", async (_label, generated, visible) => {
    const normalized = normalizeModelUsage({
      prompt_tokens: 100, completion_tokens: generated, total_tokens: 100 + generated,
      completion_tokens_details: { reasoning_tokens: 8 }
    });
    expect(normalized).toEqual({ inputTokens: 100, outputTokens: visible, reasoningTokens: 8, totalTokens: 100 + generated });
    const usage = { ...normalized };
    const chat = chatOf(await exportEvents(format, chatEvents({ usage })));
    expect(attrs(chat)).toMatchObject({
      "gen_ai.usage.input_tokens": { intValue: "100" },
      "gen_ai.usage.output_tokens": { intValue: String(generated) },
      "gen_ai.usage.reasoning.output_tokens": { intValue: "8" },
      "gen_ai.usage.total_tokens": { intValue: String(100 + generated) }
    });
    expect(usage).toEqual(normalized);
  });

  it("exports call-specific cache and reasoning usage from an unretracted stream failure", async () => {
    const usage = { ...DETAILED_USAGE, outputTokens: 5, reasoningTokens: 8, totalTokens: 113 };
    const chat = chatOf(await exportEvents(format, [
      event("start", "run.started"), event("request", "model.requested", { model: "fixture", turn: 0 }),
      event("failure", "model.stream.failed", { turn: 0, usage }),
      event("end", "run.failed", { usage: { ...DETAILED_USAGE } })
    ]));
    expect(attrs(chat)).toMatchObject({
      "gen_ai.usage.output_tokens": { intValue: "13" },
      "gen_ai.usage.reasoning.output_tokens": { intValue: "8" },
      "gen_ai.usage.cache_read.input_tokens": { intValue: "60" },
      "gen_ai.usage.cache_write.input_tokens": { intValue: "20" },
      "gen_ai.usage.total_tokens": { intValue: "113" }
    });
    expect(chat.status.code).toBe(2);
  });

  it.each(["run.finished", "run.failed", "run.cancelled"] as const)(
    "omits aggregate usage details when %s closes an unfinished chat", async (kind) => {
      const end = { ...event("end", kind, { usage: { ...DETAILED_USAGE } }), timestamp: "2026-01-01T00:00:01.000Z" };
      const chat = chatOf(await exportEvents(format, [
        event("start", "run.started"), event("request", "model.requested", { model: "fixture", turn: 0 }), end
      ]));
      expectDetailsAbsent(chat);
      expect(chat.status.code).toBe(2);
      expect(BigInt(chat.endTimeUnixNano) - BigInt(chat.startTimeUnixNano)).toBe(1_000_000_000n);
    }
  );

  it("omits output counts whose reasoning-inclusive sum is unsafe", async () => {
    const chat = chatOf(await exportEvents(format, chatEvents({ usage: { outputTokens: Number.MAX_SAFE_INTEGER, reasoningTokens: 1 } })));
    expect(Object.hasOwn(attrs(chat), "gen_ai.usage.output_tokens")).toBe(false);
    expect(attrs(chat)["gen_ai.usage.reasoning.output_tokens"]).toEqual({ intValue: "1" });
  });

  it("CONTROL: keeps output unchanged for absent, zero, invalid or inherited reasoning", async () => {
    for (const reasoningTokens of [0, -1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "8", null, true]) {
      const chat = chatOf(await exportEvents(format, chatEvents({ usage: { ...TOTALS, reasoningTokens } })));
      expect(attrs(chat)["gen_ai.usage.output_tokens"]).toEqual({ intValue: "25" });
      expectDetailsAbsent(chat);
    }
    await withPrototypeValues({ reasoningTokens: 8 }, async () => {
      const chat = chatOf(await exportEvents(format, chatEvents({ usage: { ...TOTALS } })));
      expect(attrs(chat)["gen_ai.usage.output_tokens"]).toEqual({ intValue: "25" });
      expectDetailsAbsent(chat);
    });
  });

  it("does not fabricate output from absent, invalid or inherited visible counts", async () => {
    for (const outputTokens of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "5", null, true]) {
      const chat = chatOf(await exportEvents(format, chatEvents({ usage: { outputTokens, reasoningTokens: 8 } })));
      expect(Object.hasOwn(attrs(chat), "gen_ai.usage.output_tokens")).toBe(false);
    }
    const absent = chatOf(await exportEvents(format, chatEvents({ usage: { reasoningTokens: 8 } })));
    expect(Object.hasOwn(attrs(absent), "gen_ai.usage.output_tokens")).toBe(false);
    await withPrototypeValues({ outputTokens: 5 }, async () => {
      const chat = chatOf(await exportEvents(format, chatEvents({ usage: { reasoningTokens: 8 } })));
      expect(Object.hasOwn(attrs(chat), "gen_ai.usage.output_tokens")).toBe(false);
    });
  });

  it("preserves the smallest and largest positive safe integer details", async () => {
    for (const value of [1, Number.MAX_SAFE_INTEGER]) {
      const usage = Object.fromEntries(DETAILS.map(([field]) => [field, value]));
      const chat = chatOf(await exportEvents(format, chatEvents({ usage })));
      for (const [, key] of DETAILS) expect(attrs(chat)[key], key).toEqual({ intValue: String(value) });
    }
  });

  it("CONTROL: omits absent and zero usage details", async () => {
    const responses: JsonObject[] = [
      {}, { usage: {} }, { usage: TOTALS },
      { usage: { ...TOTALS, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, reasoningTokens: 0 } }
    ];
    for (const response of responses) {
      expectDetailsAbsent(chatOf(await exportEvents(format, chatEvents(response))));
    }
  });

  it("CONTROL: omits negative, fractional, non-finite, unsafe and non-numeric details", async () => {
    for (const value of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "5", null, true]) {
      const usage = { ...TOTALS, ...Object.fromEntries(DETAILS.map(([field]) => [field, value])) };
      expectDetailsAbsent(chatOf(await exportEvents(format, chatEvents({ usage }))));
    }
  });

  it("keeps valid details when a sibling count is invalid", async () => {
    for (const [invalidField, invalidKey] of DETAILS) {
      const usage = { ...DETAILED_USAGE, [invalidField]: 0.5, totalTokens: invalidField === "reasoningTokens" ? 125 : 130 };
      const chat = chatOf(await exportEvents(format, chatEvents({ usage })));
      expect(Object.hasOwn(attrs(chat), invalidKey)).toBe(false);
      for (const [, key, value] of DETAILS) {
        if (key !== invalidKey) expect(attrs(chat)[key], key).toEqual({ intValue: String(value) });
      }
    }
  });

  it("CONTROL: ignores Object.prototype usage detail values", async () => {
    await withPrototypeValues(COUNTS, async () => {
      expectDetailsAbsent(chatOf(await exportEvents(format, chatEvents({ usage: { ...TOTALS } }))));
    });
  });

  it("CONTROL: ignores an Object.prototype usage container", async () => {
    await withPrototypeValues({ usage: { ...DETAILED_USAGE } }, async () => {
      expectDetailsAbsent(chatOf(await exportEvents(format, chatEvents())));
    });
  });

  it("CONTROL: ignores an inherited response data container", async () => {
    const events = chatEvents();
    events[2] = Object.assign(Object.create({ data: { turn: 0, usage: { ...DETAILED_USAGE } } }), {
      id: "response", kind: "model.responded", runId: "run-usage-detail", traceId: "trace-usage-detail",
      timestamp: "2026-01-01T00:00:00.000Z"
    }) as TraceEvent;
    expectDetailsAbsent(chatOf(await exportEvents(format, events)));
  });

  it("CONTROL: never forwards raw event payloads under the new usage attribute names", async () => {
    const injected = Object.fromEntries(DETAILS.map(([, key]) => [key, CONTENT]));
    const spans = await exportEvents(format, [
      event("start", "run.started", { agentId: "fixture", ...injected }),
      event("request", "model.requested", { model: "fixture", turn: 0, ...injected }),
      event("response", "model.responded", { turn: 0, ...injected }),
      event("point", "memory.recalled", injected),
      event("end", "run.finished", injected)
    ]);
    expect(spans).toHaveLength(3);
    for (const span of spans) {
      expectDetailsAbsent(span);
      for (const entry of span.events ?? []) {
        for (const [, key] of DETAILS) expect(entry.attributes.some((attribute) => attribute.key === key)).toBe(false);
      }
    }
    expect(JSON.stringify(spans)).not.toContain(CONTENT);
  });

  it("exports functionModel usage through createOmega without content capture", async () => {
    const { sink, bodies } = capture();
    const events: TraceEvent[] = [];
    try {
      const model = functionModel({ id: "fixture", respond: () => ({ content: CONTENT, usage: { ...DETAILED_USAGE } }) });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: CONTENT, memory: false });
      await createOmega({ providers: [model], agents: [assistant], trace: {
        record(entry) { events.push(entry); sink.record(entry); }
      } }).run(CONTENT);
      await sink.flush();
      const spans = format === "OTLP" ? bodies.flatMap(spansOf) : await exportEvents(format, events);
      const chat = chatOf(spans);
      for (const [, key, value] of DETAILS) expect(attrs(chat)[key], key).toEqual({ intValue: String(value) });
      expect(attrs(chat)["gen_ai.usage.output_tokens"]).toEqual({ intValue: "30" });
      expect(attrs(chat)["gen_ai.usage.total_tokens"]).toEqual({ intValue: "130" });
      expect(Object.hasOwn(attrs(chat), OLD_CACHE_KEY)).toBe(false);
      expect(JSON.stringify(spans)).not.toContain(CONTENT);
      expect(model.calls).toBe(1);
    } finally { sink.close(); }
  });
});

it("allowlists the current usage detail names but not cache_creation", () => {
  for (const [, key] of DETAILS) expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key), key).toBe(true);
  expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(OLD_CACHE_KEY)).toBe(false);
});
