import { describe, expect, it } from "vitest";
import { toFutureAgiTraceRequest } from "./futureagi-spans.js";
import type { OtlpSpan } from "./otel-export.js";
import type { JsonObject, TraceEvent } from "./types.js";

// A caller that encodes a trace one span at a time (the EE Observe content body) passes each run's root and point
// events alone, with the whole trace as context. The run root's cost aggregate must still be the whole run's, so the
// per-span encoding equals the whole-trace encoding attribute for attribute.
const PRICED = "openai:gpt-4.1";
const CALL_KINDS = new Set(["model.requested", "model.responded", "model.failed", "tool.started", "tool.finished"]);
let tick = 0;
function event(kind: TraceEvent["kind"], data: JsonObject = {}, runId = "run-ctx"): TraceEvent {
  tick += 1;
  return { id: `${runId}-${kind}-${tick}`, kind, data, runId, traceId: "trace-ctx", timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, tick)).toISOString() };
}
function run(runId = "run-ctx"): TraceEvent[] {
  return [
    event("run.started", { agentId: "agent-ctx", sessionId: "s-ctx" }, runId),
    event("model.requested", { providerId: PRICED, model: PRICED, turn: 1 }, runId),
    event("model.responded", { turn: 1, usage: { inputTokens: 1_000, outputTokens: 250, totalTokens: 1_250 } }, runId),
    event("model.requested", { providerId: "unpriced:model", model: "unpriced:model", turn: 2 }, runId),
    event("model.responded", { turn: 2, usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }, runId),
    event("run.finished", {}, runId)
  ];
}
const spansOf = (request: ReturnType<typeof toFutureAgiTraceRequest>): OtlpSpan[] =>
  request.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
const rootOf = (spans: OtlpSpan[]) => spans.find((span) => span.parentSpanId === undefined && span.name.startsWith("invoke_agent "))!;
const attr = (span: OtlpSpan, key: string) => span.attributes.find((item) => item.key === key)?.value;

describe("Future AGI encoding with whole-trace context", () => {
  it("gives a run root encoded from its own events the whole run's cost, as the whole-trace encoding does", () => {
    const events = run();
    const whole = rootOf(spansOf(toFutureAgiTraceRequest(events, { captureContent: false })));
    const unit = rootOf(spansOf(toFutureAgiTraceRequest(events.filter((item) => !CALL_KINDS.has(item.kind)), { captureContent: true }, events)));
    for (const key of ["omega.usage.cost_usd", "omega.usage.cost_complete"]) expect(attr(unit, key), key).toEqual(attr(whole, key));
    expect(attr(whole, "omega.usage.cost_complete")).toEqual({ boolValue: false });
    expect((attr(whole, "omega.usage.cost_usd") as { doubleValue?: number }).doubleValue ?? 0).toBeGreaterThan(0);
  });

  it("uses only the same run's context events, never another run's", () => {
    const a = run("run-a"), b = run("run-b").slice(0, 3).concat(run("run-b").slice(-1));
    const unit = rootOf(spansOf(toFutureAgiTraceRequest(a.filter((item) => !CALL_KINDS.has(item.kind)), { captureContent: true }, [...a, ...b])));
    const whole = rootOf(spansOf(toFutureAgiTraceRequest(a, { captureContent: false })));
    for (const key of ["omega.usage.cost_usd", "omega.usage.cost_complete"]) expect(attr(unit, key), key).toEqual(attr(whole, key));
  });

  it("counts a context event passed twice (the same id) once, as the whole-trace encoding does", () => {
    const events = run("run-dup");
    const twice = [...events.slice(0, 3), events[1]!, events[2]!, ...events.slice(3)];
    const whole = rootOf(spansOf(toFutureAgiTraceRequest(events, { captureContent: false })));
    const unit = rootOf(spansOf(toFutureAgiTraceRequest(events.filter((item) => !CALL_KINDS.has(item.kind)), { captureContent: true }, twice)));
    const self = rootOf(spansOf(toFutureAgiTraceRequest(twice, { captureContent: false }, twice)));
    for (const key of ["omega.usage.cost_usd", "omega.usage.cost_complete"]) {
      expect(attr(unit, key), key).toEqual(attr(whole, key));
      expect(attr(self, key), key).toEqual(attr(whole, key));
    }
  });

  it("gives a run root with a caller trace parent the whole run's cost too", () => {
    const parent = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
    const events = run("run-parented").map((item) => item.kind === "run.started" ? { ...item, data: { ...item.data, traceParent: parent } } : item);
    const agentRoot = (spans: OtlpSpan[]) => spans.find((span) => span.name.startsWith("invoke_agent "))!;
    const whole = agentRoot(spansOf(toFutureAgiTraceRequest(events, { captureContent: false })));
    const unit = agentRoot(spansOf(toFutureAgiTraceRequest(events.filter((item) => !CALL_KINDS.has(item.kind)), { captureContent: true }, events)));
    expect(unit.parentSpanId).toBe(parent.spanId);
    expect(attr(whole, "omega.usage.cost_complete")).toEqual({ boolValue: false });
    for (const key of ["omega.usage.cost_usd", "omega.usage.cost_complete"]) expect(attr(unit, key), key).toEqual(attr(whole, key));
  });

  it("CONTROL: without context the encoding is unchanged", () => {
    const events = run();
    const rootOnly = events.filter((item) => !CALL_KINDS.has(item.kind));
    expect(toFutureAgiTraceRequest(rootOnly, { captureContent: false }, [])).toEqual(toFutureAgiTraceRequest(rootOnly, { captureContent: false }));
    expect(attr(rootOf(spansOf(toFutureAgiTraceRequest(rootOnly, { captureContent: false }))), "omega.usage.cost_complete")).toEqual({ boolValue: true });
  });
});
