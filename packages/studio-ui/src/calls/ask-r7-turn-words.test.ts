import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { expect, it } from "vitest";
import { NODE_STATUS_LOOK } from "../run/status.js";
import { withAskWords } from "../threads/turn-subagents.js";
import { askSettledWords, askTally } from "./ask-words.js";

function call(callId: string, status: StudioAskOutcome["status"], extra: Partial<StudioAskOutcome> = {}, toolName = "ask_agent"): StudioNodeToolCall {
  return { callId, toolName, source: "model", tag: null, status: "succeeded", startedAt: null, durationMs: null,
    progress: [], error: null, arguments: null, ask: {
      status, code: null, agentId: "travel-desk", agentName: "Travel Desk", runId: null, sent: 2, limit: 2, open: false, ...extra
    } };
}

const answered = call("ask-2", "done");
const pending = call("ask-1", "timed_out", { code: "ask_timeout", open: true });
const summary = (calls: StudioNodeToolCall[], look = NODE_STATUS_LOOK.done) => withAskWords(look, askSettledWords(askTally(calls)));

it("the completed Trip Planner turn counts the collected answer once and distinguishes refusal from the ask limit", () => {
  const collected = call("ask-1", "timed_out", { code: "ask_timeout", collectedBy: { callId: "collect-1", afterMs: 14_300, status: "done" } });
  const refused = call("ask-payroll", "refused", { code: "ask_refused_by_target", agentId: "payroll", agentName: "Payroll" });
  const notSent = call("ask-extra", "not_sent", { code: "ask_run_limit" });
  const collect = call("collect-1", "done", {}, "ask_agent_result");
  expect(summary([answered, collected, refused, notSent, collect]).word)
    .toBe("Turn complete · 2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)");
});

it("counts each completed collection when provider call IDs recur for different handles", () => {
  const send = (callId: string, askId: string): StudioNodeToolCall => ({
    ...call(callId, "timed_out", { code: "ask_timeout", collectedBy: { callId: "collect-1", afterMs: 14_300, status: "done" } }),
    result: { askId }
  });
  const collect = (askId: string): StudioNodeToolCall => ({
    ...call("collect-1", "done", {}, "ask_agent_result"), arguments: { askId }
  });
  const senders = [send("ask-1", "handle-a"), send("ask-2", "handle-b")];
  expect(askSettledWords(askTally([...senders, collect("handle-a"), collect("handle-b")]))).toBe("2 asks answered (2 collected later)");
  expect(askSettledWords(askTally([...senders, collect("handle-b")]))).toBe("1 ask answered (1 collected later); 1 collected");
});

it("uses a singular ask for a completed turn with one answer", () => {
  expect(summary([answered]).word).toBe("Turn complete · 1 ask answered");
});

it("shows the ask still open separately from the answer on a completed turn", () => {
  expect(summary([answered, pending]).word).toBe("Turn complete · 1 ask still open (1 answered)");
});

it("keeps Done with no asks and preserves non-done statuses with asks", () => {
  expect(summary([]).word).toBe("Done");
  expect(summary([answered], NODE_STATUS_LOOK.running)).toEqual(NODE_STATUS_LOOK.running);
  expect(summary([answered], NODE_STATUS_LOOK.failed)).toEqual(NODE_STATUS_LOOK.failed);
});
