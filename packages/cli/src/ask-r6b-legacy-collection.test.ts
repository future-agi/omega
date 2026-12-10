import { expect, it } from "vitest";
import { runAskedLines } from "./run-trace-words.js";

it.each([
  { scenario: "different handles", handle: "different-handle", linked: false },
  { scenario: "matching handles", handle: "sending-handle", linked: true },
  { scenario: "one missing handle", handle: undefined, linked: true }
])("attributes the legacy collector's run with $scenario", ({ handle, linked }) => {
  const send = { callId: "send", toolName: "ask_agent", ask: { status: "timed_out", runId: null, agentId: "desk", open: false,
    collectedBy: { callId: "reused-collector", afterMs: 9_300 } }, result: { askId: "sending-handle" } };
  const collect = { callId: "reused-collector", toolName: "ask_agent_result", ask: { status: "done", runId: "run_child", agentId: "desk", open: false },
    result: handle === undefined ? undefined : { askId: handle } };
  expect(runAskedLines({ askCalls: [send, collect] })).toEqual(linked
    ? ["asked run run_child  desk  timed out, collected by reused-collector  ask call send"]
    : ["ask call send  desk  timed out, collected by reused-collector  no asked run recorded", "asked run run_child  desk  answered  collect call reused-collector"]);
});
