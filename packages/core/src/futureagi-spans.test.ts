/**
 * TRACE-FI — the span shape Future AGI ingests.
 *
 * Future AGI's collector requires the resource attributes `project_name` and `project_type` on every
 * `resourceSpans` entry (HTTP 400 otherwise) and reads span kind, input and output, model and token
 * counts from the traceAI attribute names: `fi.span.kind`, `input.value` / `output.value`,
 * `llm.model_name`, `llm.token_count.*`, `llm.input_messages.N.message.*`,
 * `llm.output_messages.N.message.*` and `tool.name`. These tests pin that shape, the content switch,
 * and redaction.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeFutureAgiTrace, futureAgiProjectName, toFutureAgiTraceRequest } from "./futureagi-spans.js";
import type { OtlpAnyValue, OtlpKeyValue } from "./otel-export.js";
import { registerTraceEventDetailConsumer, withTraceEventDetail, type TraceEventDetail } from "./trace-detail.js";
import type { JsonObject, Message, TraceEvent, TraceEventKind } from "./types.js";

let release: () => void = () => undefined;
beforeEach(() => {
  release = registerTraceEventDetailConsumer();
});
afterEach(() => release());

let seq = 0;
function event(kind: TraceEventKind, data: JsonObject, detail?: TraceEventDetail, runId = "run-1", traceId = "trace-1"): TraceEvent {
  seq += 1;
  const recorded: TraceEvent = {
    id: `evt_${String(seq)}`,
    traceId,
    runId,
    kind,
    timestamp: new Date(Date.UTC(2026, 9, 2, 0, 0, 0, seq)).toISOString(),
    data
  };
  return detail === undefined ? recorded : withTraceEventDetail(recorded, () => detail);
}

function oneRun(secret = "sk-abcdefghijklmnopqrstuvwx"): TraceEvent[] {
  return [
    event("run.started", { agentId: "order-desk", sessionId: "session-1" }, {
      agentName: "Order desk",
      userId: "user-7",
      input: `Where is order A-1042? my key is ${secret}`
    }),
    event("model.requested", { model: "openai:gpt-4o-mini", providerId: "openai:gpt-4o-mini", turn: 1, maxOutputTokens: 512 }, {
      messages: [
        { role: "system", content: "You answer order questions." },
        { role: "user", content: `Where is order A-1042? my key is ${secret}` }
      ],
      temperature: 0.2
    }),
    event("model.responded", { turn: 1, hasToolCalls: true, hasHandoff: false, usage: { inputTokens: 40, outputTokens: 12, totalTokens: 52 } }, {
      response: { content: "", toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042", apiKey: "plain-secret-value" } }] }
    }),
    event("tool.started", { name: "lookup_order", callId: "call_1" }, {
      arguments: { orderId: "A-1042", apiKey: "plain-secret-value" },
      toolDescription: "Look up an order by its id."
    }),
    event("tool.finished", { name: "lookup_order", callId: "call_1", ok: true }, { result: { orderId: "A-1042", status: "shipped" } }),
    event("model.requested", { model: "openai:gpt-4o-mini", providerId: "openai:gpt-4o-mini", turn: 2 }, {
      messages: [{ role: "user", content: "Where is order A-1042?" }]
    }),
    event("model.responded", { turn: 2, hasToolCalls: false, hasHandoff: false, usage: { inputTokens: 60, outputTokens: 8 } }, {
      response: { content: "Order A-1042 has shipped." }
    }),
    event("run.finished", { toolResults: 1 }, { output: "Order A-1042 has shipped." })
  ];
}

function attrs(list: readonly OtlpKeyValue[]): Record<string, unknown> {
  return Object.fromEntries(list.map((entry) => [entry.key, plain(entry.value)]));
}

function plain(value: OtlpAnyValue): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("boolValue" in value) return value.boolValue;
  if ("arrayValue" in value) return value.arrayValue.values.map(plain);
  return value;
}

function spansOf(events: readonly TraceEvent[], options: Parameters<typeof toFutureAgiTraceRequest>[1] = {}) {
  const request = toFutureAgiTraceRequest(events, options);
  return request.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
}

describe("resource attributes", () => {
  it("carries project_name and project_type observe on every resourceSpans entry", () => {
    const request = toFutureAgiTraceRequest(oneRun());
    expect(request.resourceSpans).toHaveLength(1);
    const resource = attrs(request.resourceSpans[0]!.resource.attributes);
    expect(resource).toMatchObject({
      project_name: "Order desk",
      project_type: "observe",
      "service.name": "Order desk",
      "telemetry.sdk.name": "omega"
    });
    expect(resource).not.toHaveProperty("project_version_name");
  });

  it("names the project from the option first, then the agent's name, then its id, then omega", () => {
    expect(futureAgiProjectName(oneRun(), { projectName: "support-prod" })).toBe("support-prod");
    expect(futureAgiProjectName(oneRun())).toBe("Order desk");
    expect(futureAgiProjectName([event("run.started", { agentId: "triage" })])).toBe("triage");
    expect(futureAgiProjectName([event("memory.recalled", {})])).toBe("omega");
  });

  it("sends one resourceSpans entry per project when traces of two agents are exported together", () => {
    const events = [
      event("run.started", { agentId: "a" }, { agentName: "Alpha" }, "run-a", "trace-a"),
      event("run.finished", {}, undefined, "run-a", "trace-a"),
      event("run.started", { agentId: "b" }, { agentName: "Beta" }, "run-b", "trace-b"),
      event("run.finished", {}, undefined, "run-b", "trace-b")
    ];
    const request = toFutureAgiTraceRequest(events);
    expect(request.resourceSpans.map((entry) => attrs(entry.resource.attributes).project_name).sort()).toEqual(["Alpha", "Beta"]);
  });
});

describe("span shape", () => {
  it("maps the run to AGENT, model calls to LLM and tool calls to TOOL, with OTLP hex ids and parent links", () => {
    const spans = spansOf(oneRun());
    const kinds = spans.map((span) => attrs(span.attributes)["fi.span.kind"]);
    expect(kinds).toEqual(["AGENT", "LLM", "TOOL", "LLM"]);
    const root = spans[0]!;
    expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(root.parentSpanId).toBeUndefined();
    for (const child of spans.slice(1)) {
      expect(child.parentSpanId).toBe(root.spanId);
      expect(child.traceId).toBe(root.traceId);
    }
    expect(Number(root.endTimeUnixNano)).toBeGreaterThan(Number(root.startTimeUnixNano));
  });

  it("puts the run's input, output, agent and identity on the AGENT span when captureContent is true", () => {
    const root = attrs(spansOf(oneRun(), { captureContent: true })[0]!.attributes);
    expect(root).toMatchObject({
      "gen_ai.agent.id": "order-desk",
      "gen_ai.agent.name": "Order desk",
      "session.id": "session-1",
      "user.id": "user-7",
      "output.value": "Order A-1042 has shipped.",
      "output.mime_type": "text/plain"
    });
    expect(String(root["input.value"])).toContain("Where is order A-1042?");
  });

  it("puts messages, model, provider, parameters and token counts on the LLM span when captureContent is true", () => {
    const llm = attrs(spansOf(oneRun(), { captureContent: true })[1]!.attributes);
    expect(llm).toMatchObject({
      "llm.model_name": "gpt-4o-mini",
      "llm.provider": "openai",
      "llm.system": "openai",
      "llm.token_count.prompt": 40,
      "llm.token_count.completion": 12,
      "llm.token_count.total": 52,
      "llm.input_messages.0.message.role": "system",
      "llm.input_messages.0.message.content": "You answer order questions.",
      "llm.input_messages.1.message.role": "user",
      "llm.output_messages.0.message.role": "assistant",
      "llm.output_messages.0.message.tool_calls.0.tool_call.id": "call_1",
      "llm.output_messages.0.message.tool_calls.0.tool_call.function.name": "lookup_order",
      "input.mime_type": "application/json"
    });
    expect(JSON.parse(String(llm["llm.invocation_parameters"]))).toEqual({ temperature: 0.2, max_tokens: 512 });
    expect(JSON.parse(String(llm["input.value"]))).toHaveLength(2);
    const last = attrs(spansOf(oneRun(), { captureContent: true })[3]!.attributes);
    expect(last["llm.token_count.total"]).toBe(68);
    expect(last["output.value"]).toBe("Order A-1042 has shipped.");
  });

  it("names the model and vendor that answered: the routed provider, then the request's provider, then the agent's model", () => {
    const llmOf = (requested: JsonObject, responded: JsonObject) =>
      attrs(
        spansOf([
          event("run.started", { agentId: "a" }),
          event("model.requested", { turn: 1, ...requested }),
          event("model.responded", { turn: 1, ...responded }),
          event("run.finished", {})
        ])[1]!.attributes
      );
    // A model router (agent.model is the router's id): the route that answered names the vendor.
    expect(llmOf({ model: "model-router", providerId: "model-router" }, { modelRouter: { routerId: "model-router", providerId: "anthropic:claude-sonnet-4" } })).toMatchObject({
      "llm.model_name": "claude-sonnet-4",
      "llm.provider": "anthropic"
    });
    // A promoted route policy: the runtime chose another provider than agent.model.
    expect(llmOf({ model: "support-router", providerId: "openai:gpt-4o" }, {})).toMatchObject({ "llm.model_name": "gpt-4o", "llm.provider": "openai" });
    // An id with no vendor prefix names the model only.
    const plain = llmOf({ model: "local-llm", providerId: "local-llm" }, {});
    expect(plain["llm.model_name"]).toBe("local-llm");
    expect(plain).not.toHaveProperty("llm.provider");
  });

  it("puts the tool's name, description, arguments and result on the TOOL span when captureContent is true", () => {
    const tool = attrs(spansOf(oneRun(), { captureContent: true })[2]!.attributes);
    expect(tool).toMatchObject({ "tool.name": "lookup_order", "tool.description": "Look up an order by its id." });
    expect(JSON.parse(String(tool["input.value"]))).toMatchObject({ orderId: "A-1042" });
    expect(JSON.parse(String(tool["output.value"]))).toEqual({ orderId: "A-1042", status: "shipped" });
  });

  it("pairs parallel calls of the same tool by call id: each TOOL span carries its own input and output", () => {
    // toolConcurrency > 1: both calls start, then B finishes before A.
    const events = [
      event("run.started", { agentId: "reader" }, { agentName: "Reader", input: "Read both." }),
      event("tool.started", { name: "read_file", callId: "call_a" }, { arguments: { path: "/a" } }),
      event("tool.started", { name: "read_file", callId: "call_b" }, { arguments: { path: "/b" } }),
      event("tool.finished", { name: "read_file", callId: "call_b", ok: true }, { result: "CONTENT-OF-B" }),
      event("tool.finished", { name: "read_file", callId: "call_a", ok: true }, { result: "CONTENT-OF-A" }),
      event("run.finished", {}, { output: "done" })
    ];
    const tools = spansOf(events, { captureContent: true }).map((span) => attrs(span.attributes)).filter((span) => span["fi.span.kind"] === "TOOL");
    const byCall = Object.fromEntries(tools.map((tool) => [String(tool["omega.tool.call_id"]), tool]));
    expect(JSON.parse(String(byCall.call_a!["input.value"]))).toEqual({ path: "/a" });
    expect(JSON.parse(String(byCall.call_a!["output.value"]))).toBe("CONTENT-OF-A");
    expect(JSON.parse(String(byCall.call_b!["input.value"]))).toEqual({ path: "/b" });
    expect(JSON.parse(String(byCall.call_b!["output.value"]))).toBe("CONTENT-OF-B");
  });

  it("sends no span event payloads: event data stays in the process", () => {
    for (const span of spansOf(oneRun())) {
      for (const spanEvent of span.events ?? []) expect(spanEvent.attributes).toEqual([]);
    }
  });
});

describe("content switch", () => {
  it("omits prompt, answer and tool payload by default when captureContent is omitted", () => {
    const spans = spansOf(oneRun());
    const body = JSON.stringify(spans);
    expect(body).not.toContain("Where is order");
    expect(body).not.toContain("shipped");
    expect(body).not.toContain("input.value");
    expect(body).not.toContain("llm.input_messages");
  });

  it("drops every prompt, answer and tool payload when captureContent is false, and keeps the counts", () => {
    const spans = spansOf(oneRun(), { captureContent: false });
    const body = JSON.stringify(spans);
    expect(body).not.toContain("Where is order");
    expect(body).not.toContain("shipped");
    expect(body).not.toContain("input.value");
    expect(body).not.toContain("llm.input_messages");
    const llm = attrs(spans[1]!.attributes);
    expect(llm["llm.token_count.prompt"]).toBe(40);
    expect(llm["llm.model_name"]).toBe("gpt-4o-mini");
  });
});

describe("content switch: free text outside the content fields", () => {
  const googleKey = "AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345";
  function failingRun(): TraceEvent[] {
    return [
      event("run.started", { agentId: "order-desk", sessionId: "session-1" }, { agentName: "Order desk", userId: "ada@example.com", input: "hi" }),
      event("model.requested", { model: "openai:gpt-4o", providerId: "router", turn: 1 }),
      event("model.responded", {
        turn: 1,
        hasToolCalls: false,
        hasHandoff: false,
        modelRouter: {
          routerId: "router",
          providerId: "openai",
          fallbackFailures: [`gemini: 400 https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=${googleKey} API key not valid`]
        }
      }),
      event("run.failed", { error: "tool read_file failed: contents of /etc/app.conf: password hunter2" })
    ];
  }

  it("sends no provider error text, run error text or user id when captureContent is false, and keeps the counts", () => {
    const spans = spansOf(failingRun(), { captureContent: false });
    const body = JSON.stringify(spans);
    expect(body).not.toContain("generativelanguage");
    expect(body).not.toContain(googleKey);
    expect(body).not.toContain("hunter2");
    expect(body).not.toContain("ada@example.com");
    expect(body).not.toContain("omega.model.route.fallback_failures\"");
    const llm = attrs(spans[1]!.attributes);
    expect(llm["omega.model.route.fallback_failure_count"]).toBe(1);
    const root = spans[0]!;
    expect(root.status.code).toBe(2);
    expect(root.status.message).toBe("run failed");
  });

  it("sends them, redacted, when captureContent is on", () => {
    const spans = spansOf(failingRun(), { captureContent: true });
    const body = JSON.stringify(spans);
    expect(body).not.toContain(googleKey);
    const llm = attrs(spans[1]!.attributes);
    expect(String((llm["omega.model.route.fallback_failures"] as string[])[0])).toContain("API key not valid");
    expect(spans[0]!.status.message).toContain("password hunter2");
    expect(attrs(spans[0]!.attributes)["user.id"]).toBe("ada@example.com");
  });
});

describe("redaction", () => {
  it("removes secret shapes, secret-named fields and exact secret values before anything is encoded", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwx";
    const body = JSON.stringify(toFutureAgiTraceRequest(oneRun(secret), { captureContent: true }));
    expect(body).not.toContain(secret);
    expect(body).not.toContain("plain-secret-value");
    expect(body).toContain("[redacted]");
    const exact = JSON.stringify(toFutureAgiTraceRequest(oneRun(), { captureContent: true, secretValues: ["has shipped"] }));
    expect(exact).not.toContain("has shipped");
  });

  it("redacts only what it sends of a long value: the kept part is redacted, the cut is counted from the original", () => {
    const secretLike = `sk-${"b".repeat(30)}`;
    const head = `${"x".repeat(990)} ${secretLike}`;
    // A secret in the part that is cut is never scanned, so the count is of the original characters.
    const tail = ` ${"y".repeat(20_000)} sk-${"c".repeat(30)}`;
    const events = [
      event("run.started", { agentId: "a" }, { agentName: "A", input: head + tail }),
      event("run.finished", {}, { output: "done" })
    ];
    const input = String(attrs(spansOf(events, { captureContent: true, maxValueChars: 1_000 })[0]!.attributes)["input.value"]);
    expect(input).not.toContain(secretLike.slice(0, 12));
    const redactedBy = secretLike.length - "[redacted]".length;
    expect(input).toContain(`[truncated ${String(head.length + tail.length - redactedBy - 1_000)} chars]`);
  });

  it("never leaves the start of a private key block that the cut separates from its end", () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${"M".repeat(40_000)}\n-----END PRIVATE KEY-----`;
    const events = [
      event("run.started", { agentId: "a" }, { agentName: "A", input: `${"x".repeat(900)}${pem}` }),
      event("run.finished", {}, { output: "done" })
    ];
    const input = String(attrs(spansOf(events, { captureContent: true, maxValueChars: 1_000 })[0]!.attributes)["input.value"]);
    expect(input).not.toContain("BEGIN PRIVATE KEY");
    expect(input).not.toContain("MMMM");
  });

  it("truncates a value longer than maxValueChars and says so", () => {
    const events = [
      event("run.started", { agentId: "a" }, { agentName: "A", input: "x".repeat(5_000) }),
      event("run.finished", {}, { output: "done" })
    ];
    const root = attrs(spansOf(events, { captureContent: true, maxValueChars: 1_000 })[0]!.attributes);
    expect(String(root["input.value"]).length).toBeLessThan(1_100);
    expect(String(root["input.value"])).toContain("[truncated 4000 chars]");
  });
});

describe("a long run", () => {
  /** `turns` model calls, each reading a `toolChars`-character tool result into the growing history. */
  function longRun(turns: number, toolChars: number): TraceEvent[] {
    const history: Message[] = [{ role: "system", content: "You read files and summarise them." }, { role: "user", content: "Summarise the files." }];
    const events = [event("run.started", { agentId: "reader" }, { agentName: "Reader", input: "Summarise the files." })];
    const output = "z ".repeat(toolChars / 2);
    for (let turn = 1; turn <= turns; turn += 1) {
      const call = { id: `call_${String(turn)}`, name: "read_file", arguments: { path: `/f${String(turn)}` } };
      events.push(event("model.requested", { model: "openai:gpt-4o", turn }, { messages: [...history] }));
      events.push(event("model.responded", { turn, usage: { inputTokens: 1, outputTokens: 1 } }, { response: { content: "", toolCalls: [call] } }));
      events.push(event("tool.started", { name: "read_file", callId: call.id }, { arguments: call.arguments }));
      events.push(event("tool.finished", { name: "read_file", callId: call.id, ok: true }, { result: output }));
      history.push({ role: "assistant", content: "", toolCalls: [call] }, { role: "tool", toolCallId: call.id, content: output });
    }
    events.push(event("run.finished", {}, { output: "done" }));
    return events;
  }

  it("keeps each model span's history to the system prompt and the newest messages, so the body grows with turns, not turns squared", () => {
    const requests = encodeFutureAgiTrace(longRun(60, 100_000), { captureContent: true });
    const bytes = requests.reduce((sum, request) => sum + request.body.length, 0);
    // Every message whole would be ~32 MB; 60 spans of at most 4 x 16,000 characters of history is ~6 MB.
    expect(bytes).toBeLessThan(10_000_000);
    const spans = requests.flatMap((request) => (JSON.parse(request.body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ attributes: OtlpKeyValue[] }> }> }> }).resourceSpans[0]!.scopeSpans[0]!.spans);
    const last = spans.map((span) => attrs(span.attributes)).filter((span) => span["fi.span.kind"] === "LLM").at(-1)!;
    expect(last["llm.input_messages.0.message.role"]).toBe("system");
    expect(last["llm.input_messages.0.message.content"]).toBe("You read files and summarise them.");
    expect(Number(last["omega.llm.input_messages.omitted"])).toBeGreaterThan(100);
    const kept = Object.keys(last).filter((key) => /^llm\.input_messages\.\d+\.message\.role$/.test(key)).length;
    expect(kept).toBeGreaterThan(2);
    expect(last[`llm.input_messages.${String(kept - 1)}.message.role`]).toBe("tool");
    expect(last[`llm.input_messages.${String(kept - 1)}.message.tool_call_id`]).toBe("call_59");
  }, 60_000);

  it("sends a short history whole, with no omitted count", () => {
    const first = spansOf(longRun(2, 100), { captureContent: true }).map((span) => attrs(span.attributes)).filter((span) => span["fi.span.kind"] === "LLM");
    expect(first[1]!["llm.input_messages.3.message.role"]).toBe("tool");
    expect(first[1]).not.toHaveProperty("omega.llm.input_messages.omitted");
  });
});

describe("encodeFutureAgiTrace", () => {
  it("returns one JSON body per size budget, every body with the same resource", () => {
    const requests = encodeFutureAgiTrace(oneRun(), { maxBodyBytes: 2_500 });
    expect(requests.length).toBeGreaterThan(1);
    const spans = requests.reduce((sum, request) => sum + request.spanCount, 0);
    expect(spans).toBe(4);
    for (const request of requests) {
      const parsed = JSON.parse(request.body) as { resourceSpans: Array<{ resource: { attributes: OtlpKeyValue[] } }> };
      expect(attrs(parsed.resourceSpans[0]!.resource.attributes).project_name).toBe("Order desk");
    }
  });

  it("returns nothing for events that make no span", () => {
    expect(encodeFutureAgiTrace([event("model.stream.delta", {})])).toEqual([]);
  });
});
