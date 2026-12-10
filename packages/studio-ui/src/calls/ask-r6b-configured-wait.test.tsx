import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { StudioNodeCalls, StudioNodeToolCall, StudioTraceToolCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { CallsTab } from "./CallsTab.js";
import { TraceDetails } from "./TraceDetails.js";

const runId = "run-1", nodeId = "agent", startedAt = "2026-11-20T00:00:00.000Z";
const call: StudioNodeToolCall = {
  callId: "send", toolName: "ask_agent", source: "model", tag: null, status: "succeeded", startedAt, durationMs: 8_700,
  progress: [], error: null, arguments: null, ask: { status: "timed_out", code: "ask_timeout", agentId: "desk", agentName: "Travel Desk",
    sent: 1, limit: 2, runId: null, open: false, collectedBy: { callId: "failed-collect", afterMs: 9_300, status: "failed" } }
};

it.each([
  { scenario: "the start", fields: { askWait: { timeoutMs: 3_000, limit: 2 }, result: { timeoutMs: 4_000 } }, wait: "3.0 s" },
  { scenario: "the result", fields: { result: { timeoutMs: 4_000 } }, wait: "4.0 s" },
  { scenario: "neither record", fields: {}, wait: null }
])("Calls and Trace Details use a timeout from $scenario, not wall time", ({ fields, wait }) => {
  const sendingCall: StudioNodeToolCall = { ...call, ...fields };
  const node: StudioTraceToolCall = { id: "tool:send", nodeId, parentId: null, occurrence: 1, offsetMs: 0,
    kind: "tool", status: "succeeded", startedAt, endedAt: null, durationMs: 8_700, call: sendingCall };
  const tree: StudioTraceTree = { runId, status: "succeeded", live: false, contentLane: "local", throughSeq: 1,
    startedAt, endedAt: null, wallMs: 9_350, agentMs: 9_350,
    humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: 2, tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 },
    cost: { usd: null, pricedCalls: 0, unpriced: [] }, nodes: [node] };
  const calls: StudioNodeCalls = { runId, nodeId, contentLane: "local", throughSeq: 1,
    calls: [{ kind: "tool", seq: 1, at: startedAt, call: sendingCall }], streaming: null };
  const outputs = [renderToStaticMarkup(<CallsTab state={{ calls, live: null, problem: undefined }} running={false} />),
    renderToStaticMarkup(<TraceDetails node={node} tree={tree} actions={{}} />)];
  for (const output of outputs) {
    expect.soft(output).toContain("Collect failed 9.3 s after the ask");
    expect.soft(/stopped waiting at ([\d.]+ s)/u.exec(output)?.[1] ?? null).toBe(wait);
  }
});
