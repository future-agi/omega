import { describe, expect, it } from "vitest";
import { agent, createOmega } from "./framework.js";
import { futureAgiOpenSpanStarts } from "./futureagi-open-spans.js";
import { encodeFutureAgiTrace } from "./futureagi-spans.js";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST } from "./otel-attribute-allowlist.js";
import { OtelEgressSink } from "./otel-egress.js";
import type { OtlpSpan } from "./otel-export.js";
import { functionModel } from "./testing/scripted-model.js";
import type { JsonObject, TraceEvent } from "./types.js";

const SESSION = "session-semconv";
const NEW_KEYS = [
  "gen_ai.response.finish_reasons", "gen_ai.response.id", "gen_ai.request.max_tokens",
  "gen_ai.request.temperature", "gen_ai.request.top_p", "gen_ai.conversation.id", "error.type"
];
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
const attrs = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value]));
const chatOf = (spans: OtlpSpan[]) => spans.find((span) => span.name.startsWith("chat "))!;

function capture() {
  const bodies: string[] = [];
  const sink = new OtelEgressSink({
    endpoint: "http://127.0.0.1:4318", flushOnExit: false, flushIntervalMs: 60_000,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); }
  });
  return { sink, bodies };
}

function event(id: string, kind: TraceEvent["kind"], data: JsonObject = {}, runId = "run-semconv"): TraceEvent {
  return { id: `${runId}-${id}`, kind, data, runId, traceId: "trace-semconv", timestamp: "2026-01-01T00:00:00.000Z" };
}

function chatEvents(request: JsonObject = {}, response: JsonObject = {}): TraceEvent[] {
  return [
    event("start", "run.started", { agentId: "fixture" }),
    event("request", "model.requested", { model: "fixture", turn: 0, ...request }),
    event("response", "model.responded", { turn: 0, ...response }),
    event("end", "run.finished")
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

function exportFutureAgiEvents(events: TraceEvent[], context: TraceEvent[] = []) {
  return encodeFutureAgiTrace(events, { captureContent: false }, context).flatMap(({ body }) => spansOf(body));
}

async function exportResponse(raw: unknown, temperature?: number) {
  const { sink, bodies } = capture();
  try {
    const model = functionModel({ id: "fixture", respond: () => ({ content: "done", raw }) });
    const assistant = agent({
      id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false,
      ...(temperature !== undefined ? { temperature } : {})
    });
    await createOmega({ providers: [model], agents: [assistant], trace: sink }).run("hello", { sessionId: SESSION });
    await sink.flush();
    return bodies.flatMap(spansOf);
  } finally { sink.close(); }
}

describe("exported GenAI semantic convention completeness", () => {
  it.each([
    ["Anthropic summary", { id: "msg_123", stopReason: "end_turn" }, "msg_123", ["end_turn"]],
    ["Anthropic response", { id: "msg_123", stop_reason: "tool_use" }, "msg_123", ["tool_use"]],
    ["Chat Completions summary", { id: "chatcmpl_123", finishReasons: ["stop", "length"] }, "chatcmpl_123", ["stop", "length"]],
    ["Chat Completions response", { id: "chatcmpl_123", choices: [{ finish_reason: "stop" }, { finish_reason: "length" }] }, "chatcmpl_123", ["stop", "length"]],
    ["Responses summary", { id: "resp_123", finishReason: "max_output_tokens", status: "incomplete" }, "resp_123", ["max_output_tokens"]],
    ["Responses completed", { id: "resp_123", status: "completed" }, "resp_123", ["completed"]],
    ["Responses incomplete", { id: "resp_123", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "resp_123", ["max_output_tokens"]],
    ["router providerRaw", { providerRaw: { id: "msg_routed", stopReason: "end_turn" } }, "msg_routed", ["end_turn"]],
    ["Gemini response", { responseId: "gemini_123", candidates: [{ finishReason: "STOP" }] }, "gemini_123", ["STOP"]]
  ])("exports response identity and a string-array finish reason from %s", async (_label, raw, id, reasons) => {
    const chat = chatOf(await exportResponse(raw));
    expect(attrs(chat)).toMatchObject({
      "gen_ai.response.id": { stringValue: id },
      "gen_ai.response.finish_reasons": { arrayValue: { values: (reasons as string[]).map((stringValue) => ({ stringValue })) } }
    });
  });

  it("exports a 128-character response id and a 32-character finish label", async () => {
    const id = "x".repeat(128);
    const reason = "x".repeat(32);
    const chat = chatOf(await exportResponse({ id, finishReasons: [reason] }));
    expect(attrs(chat)["gen_ai.response.id"]).toEqual({ stringValue: id });
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({ arrayValue: { values: [{ stringValue: reason }] } });
  });

  it.each([0, 0.25, 1])("exports the runtime request temperature without content capture (%s)", async (temperature) => {
    const chat = chatOf(await exportResponse({}, temperature));
    expect(attrs(chat)["gen_ai.request.temperature"]).toEqual({ doubleValue: temperature });
  });

  it("maps recorded max tokens, temperature and top-p with numeric OTLP values", async () => {
    const chat = chatOf(await exportEvents(chatEvents({ maxOutputTokens: 256, temperature: 0.5, topP: 0.9 })));
    expect(attrs(chat)).toMatchObject({
      "gen_ai.request.max_tokens": { intValue: "256" },
      "gen_ai.request.temperature": { doubleValue: 0.5 },
      "gen_ai.request.top_p": { doubleValue: 0.9 }
    });
  });

  it("preserves an explicitly recorded zero top-p", async () => {
    const chat = chatOf(await exportEvents(chatEvents({ topP: 0 })));
    expect(attrs(chat)["gen_ai.request.top_p"]).toEqual({ doubleValue: 0 });
  });

  it("copies each run's session id to every root, chat, tool and point span", async () => {
    const events = ["one", "two"].flatMap((runId) => [
      event("start", "run.started", { agentId: "fixture", sessionId: `session-${runId}` }, runId),
      event("request", "model.requested", { model: "fixture", turn: 0 }, runId),
      event("response", "model.responded", { turn: 0 }, runId),
      event("tool", "tool.started", { name: "fixture", callId: "call" }, runId),
      event("tool-end", "tool.finished", { name: "fixture", callId: "call", ok: true }, runId),
      event("point", "memory.recalled", { resultCount: 0 }, runId),
      event("end", "run.finished", {}, runId)
    ]);
    const spans = await exportEvents(events);
    expect(spans).toHaveLength(8);
    for (const runId of ["one", "two"]) {
      const own = spans.filter((span) => JSON.stringify(attrs(span)["omega.run.id"]) === JSON.stringify({ stringValue: runId }));
      expect(own).toHaveLength(4);
      const session = attrs(own.find((span) => span.name.startsWith("invoke_agent "))!)["session.id"];
      expect(session).toEqual({ stringValue: `session-${runId}` });
      for (const span of own) expect(attrs(span)["gen_ai.conversation.id"]).toEqual(session);
    }
    const runtimeSpans = await exportResponse({});
    expect(runtimeSpans.length).toBeGreaterThan(1);
    for (const span of runtimeSpans) expect(attrs(span)["gen_ai.conversation.id"]).toEqual({ stringValue: SESSION });
  });

  it("exports the runtime model failure class without its error message", async () => {
    const { sink, bodies } = capture();
    const message = "private model failure payload";
    try {
      const model = functionModel({ id: "fixture", respond: () => { throw new TypeError(message); } });
      const assistant = agent({ id: "fixture", name: "Fixture", model: model.id, instructions: "Answer.", memory: false });
      await expect(createOmega({ providers: [model], agents: [assistant], trace: sink }).run("hello")).rejects.toThrow(message);
      await sink.flush();
      const chat = chatOf(bodies.flatMap(spansOf));
      expect(chat.status.code).toBe(2);
      expect(attrs(chat)["error.type"]).toEqual({ stringValue: "TypeError" });
      expect(JSON.stringify(attrs(chat)["error.type"])).not.toContain(message);
    } finally { sink.close(); }
  });

  it("exports stable error types for stream and tool failures without class metadata", async () => {
    const message = "private failure payload";
    const spans = await exportEvents([
      event("start", "run.started", { agentId: "fixture" }),
      event("request", "model.requested", { model: "fixture", turn: 0 }),
      event("failure", "model.stream.failed", { turn: 0, error: message }),
      event("tool", "tool.started", { name: "fixture", callId: "call" }),
      event("tool-end", "tool.finished", { name: "fixture", callId: "call", ok: false, error: message }),
      event("end", "run.failed", { error: message })
    ]);
    const chat = chatOf(spans);
    const tool = spans.find((span) => span.name === "execute_tool fixture")!;
    expect(chat.status.code).toBe(2);
    expect(tool.status.code).toBe(2);
    expect(attrs(chat)["error.type"]).toEqual({ stringValue: "model_error" });
    expect(attrs(tool)["error.type"]).toEqual({ stringValue: "tool_error" });
    for (const span of [chat, tool]) expect(JSON.stringify(attrs(span)["error.type"])).not.toContain(message);
  });

  it("maps an existing machine error code and class on failed calls", async () => {
    const spans = await exportEvents([
      event("start", "run.started", { agentId: "fixture" }),
      event("request", "model.requested", { model: "fixture", turn: 0 }),
      event("failure", "model.stream.failed", { turn: 0, errorCode: "E_FIXTURE", error: "private payload" }),
      event("tool", "tool.started", { name: "fixture", callId: "call" }),
      event("tool-end", "tool.finished", { name: "fixture", callId: "call", ok: false, errorClass: "RangeError", error: "private payload" }),
      event("end", "run.finished")
    ]);
    expect(attrs(chatOf(spans))["error.type"]).toEqual({ stringValue: "E_FIXTURE" });
    expect(attrs(spans.find((span) => span.name === "execute_tool fixture")!)["error.type"]).toEqual({ stringValue: "RangeError" });
  });

  it.each([
    ["empty", ""], ["over 128 characters", "x".repeat(129)], ["spaces", "private payload"],
    ["newline", "stop\n"], ["tab", "stop\t"], ["equals", "token=value"],
    ["nonprintable", "stop\u0000"], ["secret pattern", "sk" + "-test-" + "F".repeat(24)], ["non-string", 42]
  ])("CONTROL: omits response tokens containing %s", async (_label, value) => {
    const chat = chatOf(await exportResponse({
      id: value, responseId: value, finishReasons: [value], stopReason: value, stop_reason: value,
      finishReason: value, status: value, incomplete_details: { reason: value },
      choices: [{ finish_reason: value }], candidates: [{ finishReason: value }]
    }));
    expect(Object.hasOwn(attrs(chat), "gen_ai.response.id")).toBe(false);
    expect(Object.hasOwn(attrs(chat), "gen_ai.response.finish_reasons")).toBe(false);
  });

  it("CONTROL: revalidates recorded response tokens and keeps only safe finish reasons", async () => {
    const chat = chatOf(await exportEvents(chatEvents({}, {
      responseId: "private payload", finishReasons: ["stop", "token=value", "sk" + "-test-" + "F".repeat(24)]
    })));
    expect(Object.hasOwn(attrs(chat), "gen_ai.response.id")).toBe(false);
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({ arrayValue: { values: [{ stringValue: "stop" }] } });
  });

  it("CONTROL: ignores inherited raw fields, router payloads and choice reasons", async () => {
    const inherited = { id: "inherited", stopReason: "inherited", finishReasons: ["inherited"], status: "completed" };
    for (const raw of [
      Object.create(inherited),
      Object.create({ providerRaw: inherited }),
      { providerRaw: Object.create(inherited) },
      { choices: [Object.create({ finish_reason: "inherited" })], candidates: [Object.create({ finishReason: "inherited" })] },
      [], null, "not an object"
    ]) {
      const chat = chatOf(await exportResponse(raw));
      expect(Object.hasOwn(attrs(chat), "gen_ai.response.id")).toBe(false);
      expect(Object.hasOwn(attrs(chat), "gen_ai.response.finish_reasons")).toBe(false);
    }
  });

  it("CONTROL: omits absent attributes and never defaults them to empty strings or zero", async () => {
    const spans = await exportEvents(chatEvents());
    expect(spans).toHaveLength(2);
    for (const span of spans) for (const key of NEW_KEYS) expect(Object.hasOwn(attrs(span), key)).toBe(false);
    const chat = chatOf(await exportResponse({ finishReasons: [] }));
    for (const key of NEW_KEYS.filter((key) => key !== "gen_ai.conversation.id")) expect(Object.hasOwn(attrs(chat), key)).toBe(false);
  });

  it("CONTROL: omits non-finite or non-numeric request parameters", async () => {
    for (const value of [NaN, Infinity, "0.5", null]) {
      const chat = chatOf(await exportEvents(chatEvents({ maxOutputTokens: value, temperature: value, topP: value })));
      for (const key of ["gen_ai.request.max_tokens", "gen_ai.request.temperature", "gen_ai.request.top_p"]) {
        expect(Object.hasOwn(attrs(chat), key)).toBe(false);
      }
    }
  });

  it("CONTROL: error types reject message-shaped or secret-shaped class metadata", async () => {
    const spans = await exportEvents([
      event("start", "run.started", { agentId: "fixture" }),
      event("request", "model.requested", { model: "fixture", turn: 0 }),
      event("failure", "model.stream.failed", { turn: 0, errorClass: "private failure payload", error: "private failure payload" }),
      event("tool", "tool.started", { name: "fixture", callId: "call" }),
      event("tool-end", "tool.finished", { name: "fixture", callId: "call", ok: false, errorClass: "sk" + "-test-" + "F".repeat(24) }),
      event("end", "run.finished")
    ]);
    expect(attrs(chatOf(spans))["error.type"]).toEqual({ stringValue: "model_error" });
    expect(attrs(spans.find((span) => span.name === "execute_tool fixture")!)["error.type"]).toEqual({ stringValue: "tool_error" });
  });

  it("omits email-shaped runtime response ids and finish reasons but keeps finish labels", async () => {
    const chat = chatOf(await exportResponse({
      id: "person@example.invalid", finishReasons: ["person@example.invalid", "stop", "tool_calls", "MAX_TOKENS"]
    }));
    expect(Object.hasOwn(attrs(chat), "gen_ai.response.id")).toBe(false);
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({
      arrayValue: { values: ["stop", "tool_calls", "MAX_TOKENS"].map((stringValue) => ({ stringValue })) }
    });
  });

  it.each(["OTLP", "Future AGI"] as const)("revalidates field-specific response labels in %s without content capture", async (format) => {
    const events = chatEvents({}, {
      responseId: "person@example.invalid",
      finishReasons: ["person@example.invalid", "reason.with.dots", "reason/with/slashes", "x".repeat(33), "end_turn"]
    });
    const chat = chatOf(format === "OTLP" ? await exportEvents(events) : exportFutureAgiEvents(events));
    expect(Object.hasOwn(attrs(chat), "gen_ai.response.id")).toBe(false);
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({ arrayValue: { values: [{ stringValue: "end_turn" }] } });
  });

  it("rejects slash-bearing runtime response ids", async () => {
    const chat = chatOf(await exportResponse({ id: "response/private", stopReason: "stop" }));
    expect(Object.hasOwn(attrs(chat), "gen_ai.response.id")).toBe(false);
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({ arrayValue: { values: [{ stringValue: "stop" }] } });
  });

  it("rejects non-class-shaped error metadata on model and tool failures", async () => {
    for (const errorType of ["person@example.invalid", "error/private", "error:private", "E".repeat(65)]) {
      const events = [
        event("start", "run.started", { agentId: "fixture" }),
        event("request", "model.requested", { model: "fixture", turn: 0 }),
        event("failure", "model.stream.failed", { turn: 0, errorClass: errorType, errorCode: errorType }),
        event("tool", "tool.started", { name: "fixture", callId: "call" }),
        event("tool-end", "tool.finished", { name: "fixture", callId: "call", ok: false, errorClass: errorType, errorCode: errorType }),
        event("end", "run.finished")
      ];
      for (const spans of [await exportEvents(events), exportFutureAgiEvents(events)]) {
        expect(attrs(chatOf(spans))["error.type"]).toEqual({ stringValue: "model_error" });
        expect(attrs(spans.find((span) => span.name === "execute_tool fixture")!)["error.type"]).toEqual({ stringValue: "tool_error" });
      }
    }
  });

  it("CONTROL: preserves qualified error classes and the 64-character boundary", async () => {
    for (const errorClass of ["Provider.RateLimitError", "E".repeat(64)]) {
      const spans = await exportEvents([
        event("start", "run.started", { agentId: "fixture" }),
        event("request", "model.requested", { model: "fixture", turn: 0 }),
        event("failure", "model.stream.failed", { turn: 0, errorClass }),
        event("end", "run.finished")
      ]);
      expect(attrs(chatOf(spans))["error.type"]).toEqual({ stringValue: errorClass });
    }
  });

  it("gives Future AGI point spans their run's conversation id without content capture", () => {
    const spans = exportFutureAgiEvents([event("start", "run.started", { sessionId: SESSION }),
      event("point", "memory.recalled", { resultCount: 0 }), event("end", "run.finished")]);
    const point = spans.find((span) => span.name === "memory.recalled")!;
    expect(attrs(point)["session.id"]).toEqual({ stringValue: SESSION });
    expect(attrs(point)["gen_ai.conversation.id"]).toEqual({ stringValue: SESSION });
  });

  it("gives Future AGI children their own conversation id while run starts are held", () => {
    const events = ["one", "two"].flatMap((runId) => [
      event("start", "run.started", { sessionId: `session-${runId}` }, runId),
      event("request", "model.requested", { model: "fixture", turn: 0 }, runId),
      event("response", "model.responded", { turn: 0 }, runId),
      event("point", "memory.recalled", { resultCount: 0 }, runId)
    ]);
    const held = futureAgiOpenSpanStarts(events);
    expect(held.map((entry) => entry.kind)).toEqual(["run.started", "run.started"]);
    const spans = exportFutureAgiEvents(events.filter((entry) => !held.includes(entry)), held);
    expect(spans).toHaveLength(4);
    expect(spans.some((span) => span.name.startsWith("invoke_agent "))).toBe(false);
    for (const runId of ["one", "two"]) {
      const own = spans.filter((span) => JSON.stringify(attrs(span)["omega.run.id"]) === JSON.stringify({ stringValue: runId }));
      expect(own).toHaveLength(2);
      for (const span of own) {
        expect(attrs(span)["session.id"]).toEqual({ stringValue: `session-${runId}` });
        expect(attrs(span)["gen_ai.conversation.id"]).toEqual({ stringValue: `session-${runId}` });
      }
    }
  });

  it.each(["OTLP", "Future AGI"] as const)("encodes integral sampling parameters as doubles in %s", async (format) => {
    for (const temperature of [0, 1]) {
      const events = chatEvents({ temperature, topP: 1, maxOutputTokens: 0 });
      const chat = chatOf(format === "OTLP" ? await exportEvents(events) : exportFutureAgiEvents(events));
      expect(attrs(chat)["gen_ai.request.temperature"]).toEqual({ doubleValue: temperature });
      expect(attrs(chat)["gen_ai.request.top_p"]).toEqual({ doubleValue: 1 });
      expect(attrs(chat)["gen_ai.request.max_tokens"]).toEqual({ intValue: "0" });
    }
  });

  it.each(["OTLP", "Future AGI"] as const)("omits fractional, negative and unsafe max tokens in %s", async (format) => {
    for (const maxOutputTokens of [0.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
      const events = chatEvents({ maxOutputTokens });
      const chat = chatOf(format === "OTLP" ? await exportEvents(events) : exportFutureAgiEvents(events));
      expect(Object.hasOwn(attrs(chat), "gen_ai.request.max_tokens")).toBe(false);
    }
  });

  it.each(["OTLP", "Future AGI"] as const)("keeps canonical point identity and drops payload semantic keys in %s", async (format) => {
    const events = [
      event("start", "run.started", { sessionId: "session-own" }, "own"),
      event("start", "run.started", { sessionId: "session-other" }, "other"),
      event("point", "memory.recalled", {
        "omega.run.id": "other", "omega.event.kind": "model.stream.failed",
        "gen_ai.operation.name": "chat", "gen_ai.provider.name": "payload-provider",
        "error.type": "PayloadError", "gen_ai.conversation.id": "payload-session",
        "gen_ai.response.id": "payload-response", "gen_ai.response.finish_reasons": ["stop"],
        "gen_ai.request.max_tokens": 16, "gen_ai.request.temperature": 1, "gen_ai.request.top_p": 1
      }, "own"),
      event("end", "run.finished", {}, "own"), event("end", "run.finished", {}, "other")
    ];
    const spans = format === "OTLP" ? await exportEvents(events) : exportFutureAgiEvents(events);
    const point = spans.find((span) => span.name === "memory.recalled")!;
    expect(point.status.code).toBe(1);
    expect(attrs(point)).toMatchObject({
      "omega.run.id": { stringValue: "own" }, "omega.event.kind": { stringValue: "memory.recalled" },
      "gen_ai.operation.name": { stringValue: "memory" }, "gen_ai.conversation.id": { stringValue: "session-own" }
    });
    if (format === "OTLP") expect(attrs(point)["gen_ai.provider.name"]).toEqual({ stringValue: "omega" });
    for (const key of NEW_KEYS.filter((key) => key !== "gen_ai.conversation.id")) expect(Object.hasOwn(attrs(point), key)).toBe(false);
  });

  it("drops a point payload's conversation id when the run has no session", async () => {
    const spans = await exportEvents([
      event("start", "run.started"), event("point", "memory.recalled", { "gen_ai.conversation.id": "payload-session" }),
      event("end", "run.finished")
    ]);
    const point = spans.find((span) => span.name === "memory.recalled")!;
    expect(Object.hasOwn(attrs(point), "gen_ai.conversation.id")).toBe(false);
  });

  it.each(["finishReasons", "choices", "candidates"] as const)("caps 20 runtime %s at the first eight reasons", async (source) => {
    const reasons = Array.from({ length: 20 }, (_, index) => `reason_${String(index)}`);
    const values = source === "choices" ? reasons.map((finish_reason) => ({ finish_reason }))
      : source === "candidates" ? reasons.map((finishReason) => ({ finishReason })) : reasons;
    const chat = chatOf(await exportResponse({ [source]: values }));
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({
      arrayValue: { values: reasons.slice(0, 8).map((stringValue) => ({ stringValue })) }
    });
  });

  it("caps and deduplicates finish reasons across provider arrays and scalar fields in order", async () => {
    const chat = chatOf(await exportResponse({
      finishReasons: ["stop", "stop"], stopReason: "stop", stop_reason: "length", finishReason: "tool_calls",
      choices: [{ finish_reason: "length" }, { finish_reason: "end_turn" }, { finish_reason: "max_tokens" }],
      candidates: ["STOP", "MAX_TOKENS", "content_filter", "completed", "incomplete"].map((finishReason) => ({ finishReason }))
    }));
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({ arrayValue: {
      values: ["stop", "length", "tool_calls", "end_turn", "max_tokens", "STOP", "MAX_TOKENS", "content_filter"]
        .map((stringValue) => ({ stringValue }))
    } });
  });

  it("does not inspect provider reason entries after the eighth even when earlier entries are invalid", async () => {
    const reasons = [...Array.from({ length: 8 }, () => "invalid label"), "stop"];
    const chat = chatOf(await exportResponse({
      finishReasons: reasons, choices: reasons.map((finish_reason) => ({ finish_reason })),
      candidates: reasons.map((finishReason) => ({ finishReason }))
    }));
    expect(Object.hasOwn(attrs(chat), "gen_ai.response.finish_reasons")).toBe(false);
  });

  it.each(["OTLP", "Future AGI"] as const)("bounds and deduplicates recorded finish reasons in %s", async (format) => {
    const finishReasons = ["stop", "stop", ...Array.from({ length: 18 }, (_, index) => `reason_${String(index)}`)];
    const events = chatEvents({}, { finishReasons });
    const chat = chatOf(format === "OTLP" ? await exportEvents(events) : exportFutureAgiEvents(events));
    expect(attrs(chat)["gen_ai.response.finish_reasons"]).toEqual({ arrayValue: {
      values: ["stop", ...finishReasons.slice(2, 8)].map((stringValue) => ({ stringValue }))
    } });
  });

  it("allows every added semantic-convention attribute through OTLP egress", () => {
    for (const key of NEW_KEYS) expect(OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key), key).toBe(true);
  });
});
