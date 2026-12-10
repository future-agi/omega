/**
 * With content capture off, a Future AGI
 * trace is structure only, so no authored text reaches it. Before this fix a tool's description, which the agent's
 * author writes and which can carry customer content, was sent whatever the switch said. Every content-bearing field
 * below carries its own marker; names and counts are structure and stay. Values are synthetic.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toFutureAgiTraceRequest } from "./futureagi-spans.js";
import type { OtlpAnyValue, OtlpKeyValue } from "./otel-export.js";
import { registerTraceEventDetailConsumer, withTraceEventDetail, type TraceEventDetail } from "./trace-detail.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";

let release: () => void = () => undefined;
beforeEach(() => {
  release = registerTraceEventDetailConsumer();
});
afterEach(() => release());

let seq = 0;
function event(kind: TraceEventKind, data: JsonObject, detail?: TraceEventDetail): TraceEvent {
  seq += 1;
  const recorded: TraceEvent = { id: `evt_${String(seq)}`, traceId: "trace-1", runId: "run-1", kind, timestamp: new Date(Date.UTC(2026, 10, 3, 0, 0, 0, seq)).toISOString(), data };
  return detail === undefined ? recorded : withTraceEventDetail(recorded, () => detail);
}
function attrs(list: readonly OtlpKeyValue[]): Record<string, unknown> {
  return Object.fromEntries(list.map((entry) => [entry.key, plain(entry.value)]));
}
function plain(value: OtlpAnyValue): unknown {
  if ("stringValue" in value) return value.stringValue;
  if ("intValue" in value) return Number(value.intValue);
  if ("arrayValue" in value) return value.arrayValue.values.map(plain);
  return value;
}
function spansOf(events: readonly TraceEvent[], captureContent: boolean) {
  return toFutureAgiTraceRequest(events, { captureContent }).resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
}
/** The whole export request as sent: resource attributes, scopes and spans. */
function requestBody(events: readonly TraceEvent[], captureContent: boolean): string {
  return JSON.stringify(toFutureAgiTraceRequest(events, { captureContent }));
}

const MARK = {
  input: "MARK-run-input",
  output: "MARK-run-output",
  user: "MARK-user-id",
  system: "MARK-system-prompt",
  prompt: "MARK-user-prompt",
  reply: "MARK-model-reply",
  description: "MARK-tool-description refunds the card ending 4242 for ORDER-77",
  argument: "MARK-tool-argument",
  result: "MARK-tool-result",
  toolError: "MARK-tool-error",
  recalled: "MARK-recalled-memory",
  failure: "MARK-run-failure"
} as const;

function authoredRun(): TraceEvent[] {
  return [
    event("run.started", { agentId: "refund-desk", sessionId: "session-1" }, { agentName: "Refund desk", userId: MARK.user, input: MARK.input }),
    event("memory.recalled", { note: MARK.recalled }),
    event("model.requested", { model: "openai:gpt-4o-mini", providerId: "openai:gpt-4o-mini", turn: 1 }, {
      messages: [{ role: "system", content: MARK.system }, { role: "user", content: MARK.prompt }]
    }),
    event("model.responded", { turn: 1, hasToolCalls: true, hasHandoff: false, usage: { inputTokens: 30, outputTokens: 9, totalTokens: 39 } }, {
      response: { content: MARK.reply, toolCalls: [{ id: "call_1", name: "refund_card", arguments: { note: MARK.argument } }] }
    }),
    event("tool.started", { name: "refund_card", callId: "call_1" }, { arguments: { note: MARK.argument }, toolDescription: MARK.description }),
    event("tool.finished", { name: "refund_card", callId: "call_1", ok: true }, { result: { note: MARK.result } }),
    event("tool.started", { name: "notify_customer", callId: "call_2" }, { arguments: {}, toolDescription: MARK.description }),
    event("tool.finished", { name: "notify_customer", callId: "call_2", ok: false }, { error: MARK.toolError }),
    event("run.finished", { toolResults: 2 }, { output: MARK.output }),
    event("run.failed", { error: MARK.failure })
  ];
}

describe("TRACE-STRUCTURE-ONLY: content capture off sends no authored text", () => {
  it("a tool's description is not sent when content capture is off", () => {
    const tools = spansOf(authoredRun(), false).map((span) => attrs(span.attributes)).filter((a) => a["fi.span.kind"] === "TOOL");
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) expect(tool).not.toHaveProperty("tool.description");
    expect(JSON.stringify(spansOf(authoredRun(), false))).not.toContain("refunds the card");
  });

  it("every marked field is exported when capture is on (so the sweep below checks fields that are really read)", () => {
    const body = requestBody(authoredRun(), true);
    for (const [field, marker] of Object.entries(MARK)) expect(body.includes(marker), `the ${field} marker is sent with capture on`).toBe(true);
  });

  it("no field's marker reaches the request with capture off; names and counts remain", () => {
    const body = requestBody(authoredRun(), false);
    for (const [field, marker] of Object.entries(MARK)) expect(body.includes(marker), `the ${field} marker is sent with capture off`).toBe(false);
    expect(body).not.toContain("MARK-");
    expect(body).toContain("refund_card");
    expect(body).toContain("Refund desk");
    expect(body).toContain("llm.token_count.prompt");
  });

  it("control: with capture on, the description is sent (redacted and cut as other content)", () => {
    const tool = spansOf(authoredRun(), true).map((span) => attrs(span.attributes)).find((a) => a["tool.name"] === "refund_card")!;
    expect(tool["tool.description"]).toBe(MARK.description);
  });
});
