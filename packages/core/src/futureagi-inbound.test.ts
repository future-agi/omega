import { describe, expect, it, vi } from "vitest";
import { FutureAgiTraceSink } from "./futureagi-tracing.js";
import type { OtlpSpan } from "./otel-export.js";
import { withTraceEventDetail } from "./trace-detail.js";
import type { JsonObject, TraceEvent } from "./types.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT = "00f067aa0ba902b7";
const STATE = "rojo=1,congo=2";
type Envelope = { resourceSpans: Array<{ scopeSpans: Array<{ spans: OtlpSpan[] }> }> };
const spansOf = (body: string) => (JSON.parse(body) as Envelope).resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
const attributesOf = (span: OtlpSpan) => Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue]));

function event(kind: TraceEvent["kind"], second: number, data: JsonObject = {}): TraceEvent {
  return { id: kind, kind, data, runId: "fixture-run", traceId: TRACE, timestamp: `2026-01-01T00:00:0${second}.000Z` };
}

// Created only after the sink registers for details; no real provider or collector is used.
function runEvents(withState = true): TraceEvent[] {
  return [
    withTraceEventDetail(event("run.started", 0, { agentId: "fixture", traceParent: {
      traceId: TRACE, spanId: PARENT, sampled: true, ...(withState ? { traceState: STATE } : {})
    } }), () => ({ agentName: "Fixture agent", userId: "fixture-user", input: "hello fixture" })),
    event("model.requested", 1, { model: "fixture", turn: 0 }),
    event("model.responded", 2, { turn: 0 }),
    withTraceEventDetail(event("run.finished", 3), () => ({ output: "fixture answer" }))
  ];
}

function capture(flushIntervalMs = 60_000) {
  const bodies: string[] = [];
  const sink = new FutureAgiTraceSink({
    apiKey: "a", secretKey: "b", url: "http://127.0.0.1:4318/v1/traces", captureContent: true, flushOnExit: false, flushIntervalMs,
    fetch: async (_url, init) => { bodies.push(String(init?.body)); return new Response("{}", { status: 200 }); }
  });
  return { sink, bodies };
}

function expectAgentContent(span: OtlpSpan) {
  expect(attributesOf(span)).toMatchObject({
    "fi.span.kind": "AGENT", "gen_ai.agent.name": "Fixture agent", "user.id": "fixture-user",
    "input.value": "hello fixture", "output.value": "fixture answer"
  });
}

describe("Future AGI inbound W3C context", () => {
  it("keeps remote-parented agent identity and content on the Future AGI wire", async () => {
    const { sink, bodies } = capture();
    try {
      for (const entry of runEvents()) sink.record(entry);
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      expect(spans).toHaveLength(2);
      expect(spans.every((span) => span.traceId === TRACE)).toBe(true);
      const root = spans.find((span) => span.name === "invoke_agent fixture")!;
      expect(root).toMatchObject({ parentSpanId: PARENT, status: { code: 1 } });
      expectAgentContent(root);
      expect(spans.find((span) => span.name === "chat fixture")?.parentSpanId).toBe(root.spanId);
    } finally { sink.close(); }
  });

  it("retains a remote-parented agent across idle flushes and completes it once", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { sink, bodies } = capture(20);
    try {
      const events = runEvents();
      sink.record(events[0]!);
      sink.record(events[1]!);
      // Timer-driven idle flush, not explicit flush(), which intentionally sends open spans.
      await vi.advanceTimersByTimeAsync(61);
      expect(bodies).toEqual([]);
      expect(sink.stats().queued).toBe(2);
      sink.record(events[2]!);
      sink.record(events[3]!);
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      expect(spans).toHaveLength(2);
      expect(new Set(spans.map((span) => span.spanId)).size).toBe(2);
      const roots = spans.filter((span) => span.name === "invoke_agent fixture");
      expect(roots).toHaveLength(1);
      expect(roots[0]).toMatchObject({
        traceId: TRACE, parentSpanId: PARENT, status: { code: 1 },
        startTimeUnixNano: String(BigInt(Date.parse(events[0]!.timestamp)) * 1_000_000n),
        endTimeUnixNano: String(BigInt(Date.parse(events[3]!.timestamp)) * 1_000_000n)
      });
      expectAgentContent(roots[0]!);
      expect(spans.find((span) => span.name === "chat fixture")?.parentSpanId).toBe(roots[0]!.spanId);
      expect(sink.stats().queued).toBe(0);
    } finally { sink.close(); vi.useRealTimers(); }
  });

  it.each(["present", "absent"] as const)("preserves %s tracestate on the Future AGI wire", async (state) => {
    const { sink, bodies } = capture();
    try {
      for (const entry of runEvents(state === "present")) sink.record(entry);
      await sink.flush();
      const spans = bodies.flatMap(spansOf);
      expect(spans).toHaveLength(2);
      for (const span of spans) {
        if (state === "present") expect(span.traceState).toBe(STATE);
        else expect(span).not.toHaveProperty("traceState");
      }
    } finally { sink.close(); }
  });
});
