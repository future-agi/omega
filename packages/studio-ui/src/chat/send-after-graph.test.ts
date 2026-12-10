// The turn after a Graph run goes on the same thread, from the chat's latest reply (its leaf): a run started in Graph is no
// reply of the chat, so the view's leaf (the chat's own newest turn) is where the next message follows. Pins where a send starts
// from; the server then gives the agent the chat's messages only (studio chat/send.ts: turnInput), which the reply box says.
import { describe, expect, it } from "vitest";
import type { StudioChatView } from "@omega/studio-protocol/client";
import { sendAfter } from "./chat-model.js";
import { chatItems } from "./graph-runs.js";

const view = (leaf: string | null) => ({ protocol: "studio-chat/1", threadId: "thread_1", entryId: "support", leaf, activeRunId: null, transcript: [], navigation: [] }) as unknown as StudioChatView;

describe("the turn after a Graph run", () => {
  it("follows the chat's latest reply on the same thread, whatever Graph runs sit after it", () => {
    expect(sendAfter(view("run_chat_3"))).toBe("run_chat_3");
    const items = chatItems([], new Map(), [{ id: "workflow_run_g", createdAt: "2026-11-24T10:05:00Z", summary: "topic weather", result: "Finished with no output" }]);
    expect(items).toHaveLength(1);
    expect(sendAfter(view("run_chat_3"))).toBe("run_chat_3");
  });
  it("starts at the top of a thread whose chat has no reply yet", () => {
    expect(sendAfter(view(null))).toBeNull();
    expect(sendAfter(undefined)).toBeNull();
  });
});
