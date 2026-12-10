// An ask_agent call wherever a person sees it (Timing row, its details, the calls under a story row, the inspector's
// tool lines, the chat's tool call row): the words say how the ask went (answered, refused, not sent at the limit,
// timed out with an answer to collect later), from the outcome the server stamped on the call, and keep the call's time. The
// tool call's own "succeeded" (ask_agent returns a result, it does not throw) never reads as "Done" for an ask.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  StudioAskOutcome, StudioChatToolCall, StudioNodeCall, StudioNodeToolCall, StudioTraceStep, StudioTraceToolCall, StudioTraceTree
} from "@omega/studio-protocol/client";
import { ToolCallRow } from "../chat/ToolCallRow.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { usedWords } from "../inspector/step-words.js";
import { toolRowWords } from "./StepNestedCalls.js";
import { TraceDetails } from "./TraceDetails.js";
import { isProblemRow, traceTreeRows } from "./trace-rows.js";

const T0 = Date.parse("2026-10-22T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const outcome = (extra: Partial<StudioAskOutcome>): StudioAskOutcome => ({
  status: "done", code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: null, limit: null, runId: null, open: false, ...extra
});
const REFUSED = outcome({ status: "refused", code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll" });
const OPEN = outcome({ status: "timed_out", code: "ask_timeout", open: true, sent: 1, limit: 2 });
const LIMIT = outcome({ status: "not_sent", code: "ask_run_limit", sent: 2, limit: 2 });
const ANSWERED = outcome({ status: "done", runId: "run_travel_1", sent: 1, limit: 2 });

const askCall = (callId: string, took: number, ask: StudioAskOutcome | undefined, args: StudioNodeToolCall["arguments"] = { agent: "travel-desk", request: "Which train?" }): StudioNodeToolCall => ({
  callId, toolName: "ask_agent", source: "model", tag: "writes", status: "succeeded", startedAt: at(100), durationMs: took, progress: [], error: null,
  arguments: args, ...(ask === undefined ? {} : { ask })
});
const node = (call: StudioNodeToolCall): StudioTraceToolCall => ({
  kind: "tool", id: `tool:${call.callId}`, parentId: "step:planner:1", nodeId: "planner", occurrence: 1, status: "succeeded",
  startedAt: at(100), endedAt: at(100 + (call.durationMs ?? 0)), offsetMs: 100, durationMs: call.durationMs, call
});
const STEP: StudioTraceStep = {
  kind: "step", id: "step:planner:1", parentId: null, nodeId: "planner", occurrence: 1, status: "succeeded", startedAt: at(50), endedAt: at(6000), offsetMs: 50,
  durationMs: 5950, nodeKind: "agent", input: null, output: null, error: null, agentMs: 5950, humanWaitMs: 0, modelCalls: 0, toolCalls: 4,
  tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }
};
const CALLS = {
  refused: askCall("a1", 6, REFUSED, { agent: "payroll", request: "What is the allowance?" }),
  open: askCall("a2", 3000, OPEN),
  limit: askCall("a3", 7, LIMIT),
  answered: askCall("a4", 1200, ANSWERED)
};
const tree = (calls: readonly StudioNodeToolCall[], lane: StudioTraceTree["contentLane"] = "local"): StudioTraceTree => ({
  runId: "workflow_run_0123456789abcdef", status: "succeeded", live: false, contentLane: lane, throughSeq: 20, startedAt: at(0), endedAt: at(6100),
  wallMs: 6100, agentMs: 5950, humanWaitMs: 0, idleMs: 0, modelCalls: 0, toolCalls: calls.length, tokens: STEP.tokens, cost: STEP.cost,
  nodes: [STEP, ...calls.map(node)]
});
const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
const wrap = (element: React.ReactElement) => renderToStaticMarkup(<ConnectionProvider connection={connection}>{element}</ConnectionProvider>);

describe("Timing rows: an ask_agent call says how the ask went, with its time", () => {
  it("refused, timed out open, not sent at the limit, answered", () => {
    const rows = traceTreeRows(tree(Object.values(CALLS)), () => "Trip Planner").rows.filter((row) => row.kind === "tool");
    expect(rows.map((row) => row.meta)).toEqual([
      "Refused by policy · Payroll did not receive the question · 0.0 s",
      "Stopped waiting · answer can be collected later · 3.0 s",
      "Not sent · ask limit 2 of 2 · 0.0 s",
      "Answered by Travel Desk · 1.2 s"
    ]);
    for (const row of rows) expect(row.meta).not.toContain("Done");
  });

  it("the words hold with the content lane off: the outcome is run state, the arguments are not kept", () => {
    const off = Object.values(CALLS).map((call) => ({ ...call, arguments: null }));
    const rows = traceTreeRows(tree(off, "off"), () => "Trip Planner").rows.filter((row) => row.kind === "tool");
    expect(rows.map((row) => row.meta)).toEqual([
      "Refused by policy · Payroll did not receive the question · 0.0 s", "Stopped waiting · answer can be collected later · 3.0 s", "Not sent · ask limit 2 of 2 · 0.0 s", "Answered by Travel Desk · 1.2 s"
    ]);
  });

  it("an ask that got no answer is not a success row: it says its outcome and shows under Only problems", () => {
    const rows = traceTreeRows(tree(Object.values(CALLS)), () => "Trip Planner").rows.filter((row) => row.kind === "tool");
    expect(rows.map((row) => row.ask)).toEqual(["refused", "timed_out", "not_sent", "done"]);
    expect(rows.map((row) => isProblemRow(row))).toEqual([true, true, true, false]);
  });

  it("another tool's row, and an ask with no outcome stamped, read as before", () => {
    const plain = { ...askCall("t1", 100, undefined), toolName: "lookup_order", tag: "read-only" as const, arguments: { order_id: "A-1001" } };
    const rows = traceTreeRows(tree([plain, askCall("a9", 100, undefined)]), () => "Trip Planner").rows.filter((row) => row.kind === "tool");
    expect(rows.map((row) => row.meta)).toEqual(["Done · 0.1 s · read-only", "Done · 0.1 s · writes"]);
    expect(rows.map((row) => row.ask)).toEqual([undefined, undefined]);
  });
});

describe("the details of an ask_agent call", () => {
  it("Status says the ask's outcome", () => {
    const status = (call: StudioNodeToolCall) => {
      const html = wrap(<TraceDetails node={node(call)} tree={tree([call])} actions={{}} />);
      return /<dt>Status<\/dt><dd[^>]*>([^<]*)<\/dd>/.exec(html)?.[1];
    };
    expect(status(CALLS.refused)).toBe("Refused by policy · Payroll did not receive the question");
    expect(status(CALLS.open)).toBe("Stopped waiting · answer can be collected later");
    expect(status(CALLS.limit)).toBe("Not sent · ask limit 2 of 2");
    expect(status(CALLS.answered)).toBe("Answered by Travel Desk");
  });
});

describe("the other places an ask_agent call is listed", () => {
  it("the calls under a story row", () => {
    expect(toolRowWords(CALLS.refused)).toBe('ask_agent(agent: "payroll", request: "What is the allowance?") · Refused by policy · Payroll did not receive the question');
    expect(toolRowWords(CALLS.open)).toBe('ask_agent(agent: "travel-desk", request: "Which train?") · Stopped waiting · answer can be collected later');
    expect(toolRowWords({ ...CALLS.answered, arguments: null })).toBe("ask_agent · Answered by Travel Desk");
  });

  it("the inspector's tool lines", () => {
    const calls: StudioNodeCall[] = Object.values(CALLS).map((call, index) => ({ kind: "tool", seq: index + 1, at: at(100), call }));
    expect(usedWords(calls, undefined).tools).toEqual([
      "ask_agent · Refused by policy · Payroll did not receive the question", "ask_agent · Stopped waiting · answer can be collected later", "ask_agent · Not sent · ask limit 2 of 2",
      "ask_agent · Answered by Travel Desk"
    ]);
  });

  it("the chat's tool call row", () => {
    const chat = (ask: StudioAskOutcome | undefined): StudioChatToolCall => ({
      id: "a1", name: "ask_agent", arguments: null, ok: true, result: null, error: null, ...(ask === undefined ? {} : { ask })
    });
    const refused = renderToStaticMarkup(<ul><ToolCallRow call={chat(REFUSED)} /></ul>);
    expect(refused).toContain("Refused by policy · Payroll did not receive the question");
    expect(refused).not.toContain(">Done<");
    expect(renderToStaticMarkup(<ul><ToolCallRow call={chat(LIMIT)} /></ul>)).toContain("Not sent · ask limit 2 of 2");
    expect(renderToStaticMarkup(<ul><ToolCallRow call={chat(undefined)} /></ul>)).toContain("Done");
  });
});

describe("a timed-out ask a later call collected, wherever it is listed", () => {
  const COLLECTED = outcome({ status: "timed_out", code: "ask_timeout", open: false, sent: 1, limit: 2, collectedBy: { callId: "call-4", afterMs: 3_000 } });
  const collected = { ...askCall("call-1", 8700, COLLECTED), askWait: { timeoutMs: 3_000, limit: 2 } };
  // The call's own 3.0 s wait where the view has the call; afterMs (3.0 s here) is when call-4 collected it.
  const WORDS = "Timed out after 3.0 s · collected by call-4, 3.0 s after the ask";
  const NO_WAIT = "Timed out · collected by call-4, 3.0 s after the ask";

  it("Timing rows, the details, the calls under a story row and the inspector say who collected it", () => {
    const rows = traceTreeRows(tree([collected]), () => "Trip Planner").rows.filter((row) => row.kind === "tool");
    // The timing row shows wall time separately and leaves the wait out.
    expect(rows.map((row) => row.meta)).toEqual([`${NO_WAIT} · 8.7 s`]);
    const html = wrap(<TraceDetails node={node(collected)} tree={tree([collected])} actions={{}} />);
    expect(/<dt>Status<\/dt><dd[^>]*>([^<]*)<\/dd>/.exec(html)?.[1]).toBe(WORDS);
    expect(toolRowWords(collected)).toBe(`ask_agent(agent: "travel-desk", request: "Which train?") · ${WORDS}`);
    expect(usedWords([{ kind: "tool", seq: 1, at: at(100), call: collected }], undefined).tools).toEqual([`ask_agent · ${WORDS}`]);
  });

  it("the chat's tool call row says who collected it instead of offering later collection", () => {
    const chat: StudioChatToolCall = { id: "call-1", name: "ask_agent", arguments: null, ok: true, result: null, error: null, ask: COLLECTED };
    const html = renderToStaticMarkup(<ul><ToolCallRow call={chat} /></ul>);
    // A chat tool call carries no duration: the words say when it was collected, never the collection time as the wait.
    expect(html).toContain(NO_WAIT);
    expect(html).not.toContain("answer can be collected later");
  });
});
