import { expect, it } from "vitest";
import { runAskedLines, traceAskedLines } from "./run-trace-words.js";

it("a failed collection is a failure in both the run detail and the forward link", () => {
  const call = { callId: "send", toolName: "ask_agent", ask: { status: "timed_out", runId: "run_desk", agentId: "desk", open: false,
    collectedBy: { callId: "collect-1", afterMs: 9300, status: "failed" } } };
  const link = { callId: "send", toRunId: "run_desk", agentId: "desk", status: "failed" };
  const line = "asked run run_desk  desk  collect failed in collect-1 (ask wait timed out) · check ask_agent_result's code with --tree --json  ask call send";
  expect.soft(runAskedLines({ askCalls: [call] })).toEqual([line]);
  expect.soft(traceAskedLines({ askedRuns: [link] }, new Map([["send", call.ask]]))).toEqual([line]);
});
