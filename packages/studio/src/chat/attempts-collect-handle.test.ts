import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { expect, it } from "vitest";
import { replyOf } from "./attempts.js";

it("retains the finish's exact open ask handle even when the result body is omitted", () => {
  const view = { status: "succeeded", steps: [{ kind: "agent", status: "succeeded", output: { content: "The desk is still checking." } }] } as unknown as StudioRunView;
  const ask = { status: "timed_out", code: "ask_timeout", open: true, agentId: "travel-desk", agentName: "Travel Desk", runId: null, sent: 1, limit: 2 };
  const finish = (callId: string, handle: JsonObject) => ({ kind: "studio.tool.finished", nodeId: "agent", metadata: { toolCall: {
    callId, toolName: "ask_agent", ok: true, ask, ...handle
  } } });
  const reply = replyOf(view, [finish("call-with-handle", { askId: "ask_rail" }), finish("call-without-handle", {})]);
  expect(reply.toolCalls[0]).toMatchObject({ id: "call-with-handle", askId: "ask_rail", result: null, ask });
  expect(reply.toolCalls[1]).not.toHaveProperty("askId");
});
