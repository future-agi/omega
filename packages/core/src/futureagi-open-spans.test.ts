/**
 * TRACE-FI — the start events the Future AGI sink holds back while their span is still open.
 */

import { describe, expect, it } from "vitest";
import { futureAgiOpenSpanStarts } from "./futureagi-open-spans.js";
import type { JsonObject, TraceEvent, TraceEventKind } from "./types.js";

let seq = 0;
function event(kind: TraceEventKind, data: JsonObject = {}, runId = "run-1"): TraceEvent {
  seq += 1;
  return { id: `evt_${String(seq)}`, traceId: "trace-1", runId, kind, timestamp: new Date(Date.UTC(2026, 9, 3, 0, 0, seq)).toISOString(), data };
}

describe("futureAgiOpenSpanStarts", () => {
  it("names the run, the model call and the tool call that have not ended", () => {
    const started = event("run.started", { agentId: "a" });
    const firstCall = event("model.requested", { model: "openai:gpt-4o", turn: 1 });
    const firstReply = event("model.responded", { model: "openai:gpt-4o", turn: 1 });
    const tool = event("tool.started", { name: "lookup_order", callId: "call_1" });
    const secondCall = event("model.requested", { model: "openai:gpt-4o", turn: 2 });
    const recall = event("memory.recalled", { query: "x" });
    const open = futureAgiOpenSpanStarts([recall, secondCall, tool, firstReply, firstCall, started]);
    expect(open).toEqual([started, tool, secondCall]);
  });

  it("keeps a tool call open until its own call id finishes, when another call of the same tool finishes first", () => {
    const started = event("run.started", { agentId: "a" });
    const callA = event("tool.started", { name: "read_file", callId: "call_a" });
    const callB = event("tool.started", { name: "read_file", callId: "call_b" });
    const finishedB = event("tool.finished", { name: "read_file", callId: "call_b", ok: true });
    expect(futureAgiOpenSpanStarts([started, callA, callB, finishedB])).toEqual([started, callA]);
  });

  it("still pairs by tool name when an event carries no call id", () => {
    const started = event("run.started", { agentId: "a" });
    const call = event("tool.started", { name: "read_file" });
    const finished = event("tool.finished", { name: "read_file", ok: true });
    expect(futureAgiOpenSpanStarts([started, call, finished])).toEqual([started]);
  });

  it("names nothing in a run that has finished, failed or been cancelled, ended spans or not", () => {
    for (const end of ["run.finished", "run.failed", "run.cancelled"] as const) {
      const events = [event("run.started", { agentId: "a" }), event("model.requested", { turn: 1 }), event("tool.started", { name: "t", callId: "c" }), event(end)];
      expect(futureAgiOpenSpanStarts(events)).toEqual([]);
    }
  });

  it("keeps runs apart: one run ending does not close another run's spans in the same trace", () => {
    const parent = event("run.started", { agentId: "parent" }, "run-p");
    const child = event("run.started", { agentId: "child" }, "run-c");
    const childCall = event("model.requested", { turn: 1 }, "run-c");
    const childEnd = event("run.finished", {}, "run-c");
    expect(futureAgiOpenSpanStarts([parent, child, childCall, childEnd])).toEqual([parent]);
  });
});
