import type { StudioAskOutcome, StudioChatAgentMessage } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { applyChatFrame, liveReply, withLiveReply } from "./chat-model.js";

const cases = [
  ["ask_agent", "refused", false], ["ask_agent", "not_sent", false], ["ask_agent", "failed", false],
  ["ask_agent_result", "refused", false], ["ask_agent_result", "not_sent", false], ["ask_agent_result", "failed", false],
  ["ask_agent", "open", true], ["ask_agent", "timed_out", true], ["ask_agent_result", "done", true],
  ["other_tool", "failed", true]
] as const;

function fixture(name: string, status: StudioAskOutcome["status"], ok: boolean, streamHasAsk = true) {
  const ask: StudioAskOutcome = { status, code: null, agentId: "travel-desk", agentName: "Travel Desk", sent: 1, limit: 2,
    runId: null, open: status === "open" || status === "timed_out" };
  const snapshot: StudioChatAgentMessage = { role: "agent", turn: "t1", runId: "run_1", status: "running", text: "", error: null,
    toolCalls: [{ id: "ask-1", name, arguments: null, ok, result: null, error: null, ask }] };
  const live = applyChatFrame(liveReply(snapshot.runId), { event: "workflow.tool", data: JSON.stringify({
    kind: "studio.tool.finished", metadata: { toolCall: { callId: "ask-1", toolName: name, source: "model",
      ok: true, error: null, ...(streamHasAsk ? { ask } : {}) } }
  }) });
  return { snapshot, live };
}

describe("chat ask success after a live execution succeeds", () => {
  it.each(cases)("merges a %s snapshot with %s outcome as ok:%s", (name, status, ok) => {
    const { snapshot, live } = fixture(name, status, ok);
    expect(withLiveReply([snapshot], live)[0]).toMatchObject({ toolCalls: [{ ok, error: null }] });
  });

  it.each(cases)("adds a stream-only %s call with %s outcome as ok:%s", (name, status, ok) => {
    const { snapshot, live } = fixture(name, status, ok);
    expect(withLiveReply([{ ...snapshot, toolCalls: [] }], live)[0]).toMatchObject({ toolCalls: [{ ok, error: null }] });
  });

  it("uses the snapshot outcome if the stream did not include it", () => {
    const { snapshot, live } = fixture("ask_agent", "refused", false, false);
    expect(withLiveReply([snapshot], live)[0]).toMatchObject({ toolCalls: [{ ok: false, error: null }] });
  });

  it("uses a failed ask result when a finish supplies the result without a separate outcome", () => {
    const { snapshot } = fixture("ask_agent_result", "failed", false);
    const live = applyChatFrame(liveReply(snapshot.runId), { event: "workflow.tool", data: JSON.stringify({
      kind: "studio.tool.finished", metadata: { toolCall: { callId: "ask-1", toolName: "ask_agent_result", source: "model",
        ok: true, error: null, result: { status: "failed" } } }
    }) });
    expect(withLiveReply([{ ...snapshot, toolCalls: [] }], live)[0]).toMatchObject({ toolCalls: [{ ok: false, error: null }] });
  });
});
