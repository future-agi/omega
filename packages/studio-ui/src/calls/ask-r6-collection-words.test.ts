import { expect, it } from "vitest";
import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { askOutcomeLook } from "./ask-words.js";
import { askedRunHref, askedRunOf } from "./AskedRunLink.js";

it("a failed collection has failure wording and tone on the settled timeout", () => {
  const collectedBy = { callId: "collect-1", afterMs: 9300, status: "failed" as const };
  const ask: StudioAskOutcome = { status: "timed_out", code: "ask_timeout", agentId: "desk", agentName: "Travel Desk",
    runId: null, sent: 1, limit: null, open: false, collectedBy };
  expect(askOutcomeLook(ask, 3000, "ask_agent")).toMatchObject({
    tone: "error", word: "Collect failed 9.3 s after the ask (collect-1) · stopped waiting at 3.0 s · check the collect call for its code"
  });
});

it("a collect timeout on a handle points to the collect call without giving an ask wait", () => {
  const ask: StudioAskOutcome = { status: "open", code: null, agentId: "desk", agentName: "Travel Desk",
    runId: null, sent: 1, limit: null, open: false, collectedBy: { callId: "collect-1", afterMs: 9300, status: "timed_out" } };
  expect(askOutcomeLook(ask, 3000, "ask_agent")).toMatchObject({
    tone: "warning", word: "Collect timed out 9.3 s after the ask (collect-1) · check the collect call for its code"
  });
});

it("links a retained running child using the row's own agent and run IDs", () => {
  const call = { toolName: "ask_agent", status: "running", askedRunId: "run_desk", askedAgentId: "desk" } as StudioNodeToolCall;
  const asked = askedRunOf(call);
  expect(asked).toEqual({ runId: "run_desk", agentId: "desk", agentName: null });
  expect(askedRunHref(asked!, "#/")).toContain("desk");
});
