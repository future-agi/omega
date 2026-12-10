import { expect, it } from "vitest";
import { runAskedLines } from "./run-trace-words.js";

it.each([false, true])("groups a status-marked collection with its sender (handle recorded: %s)", (hasHandle) => {
  const agent = { agentId: "desk", agentName: "Travel Desk" };
  const body = hasHandle ? { result: { askId: "fixture-handle" } } : {};
  const sender = {
    callId: "send", toolName: "ask_agent", ...body,
    ask: { ...agent, status: "timed_out", open: false, runId: null, collectedBy: { callId: "collect", afterMs: 1000, status: "done" } }
  };
  const collector = {
    callId: "collect", toolName: "ask_agent_result", ...body, ask: { ...agent, status: "done", open: false, runId: "fixture-child" }
  };
  const expected = ["asked run fixture-child  Travel Desk  timed out, collected by collect  ask call send"];
  expect(runAskedLines({ askCalls: [sender, collector] })).toEqual(expected);
  expect(runAskedLines({ askCalls: [collector, sender] })).toEqual(expected);
});

it.each([
  { status: "done", handle: "different-handle" },
  { status: "failed", handle: "fixture-handle" }
])("keeps rows separate when the collector disagrees with the marker ($status, $handle)", ({ status, handle }) => {
  const sender = {
    callId: "send", toolName: "ask_agent", result: { askId: "fixture-handle" },
    ask: { agentId: "desk", status: "open", open: false, collectedBy: { callId: "collect", afterMs: 1000, status: "done" } }
  };
  const collector = {
    callId: "collect", toolName: "ask_agent_result", result: { askId: handle }, ask: { agentId: "desk", status, runId: "fixture-child" }
  };
  expect(runAskedLines({ askCalls: [sender, collector] })).toEqual([
    "ask call send  desk  collected by collect  no asked run recorded",
    `asked run fixture-child  desk  ${status === "done" ? "answered" : "failed"}  collect call collect`
  ]);
});
