import { expect, it } from "vitest";
import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { askSettledWords, askTally } from "./ask-words.js";

const call = (callId: string, toolName: string, ask: StudioAskOutcome): StudioNodeToolCall => ({
  callId, toolName, ask, source: "model", status: "succeeded", arguments: null,
  tag: null, startedAt: null, durationMs: null, progress: [], error: null
});
const timeout: StudioAskOutcome = {
  status: "timed_out", open: false, code: "ask_timeout", agentId: "desk", agentName: "Travel Desk", runId: null, limit: 2, sent: 1
};

it.each(["failed", undefined] as const)("counts a same-turn failed collection as one unanswered ask (marker status: %s)", (status) => {
  const sender = call("send", "ask_agent", {
    ...timeout, collectedBy: { callId: "collect", afterMs: 1000, ...(status === undefined ? {} : { status }) }
  });
  const collector = call("collect", "ask_agent_result", { ...timeout, status: "failed", code: "ask_target_failed" });
  expect(askSettledWords(askTally([sender, collector]))).toBe("1 no answer");
});

it("reports a failed collection on a sending turn even without the collecting row", () => {
  const sender = call("send", "ask_agent", { ...timeout, collectedBy: { callId: "collect", afterMs: 1000, status: "failed" } });
  expect(askSettledWords(askTally([sender]))).toBe("1 no answer");
});
