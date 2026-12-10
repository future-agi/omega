// A message sent from an Agent entry's Graph continues the branch Graph shows, as Chat's does (chat-model.ts sendAfter):
// it is sent after the newest chat reply of the shown branch, never the thread's newest reply on another branch.
import type { StudioClient } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { startEntryRun } from "./run-target.js";
import { shownChatLeaf } from "../story/send-after.js";

function fakeApi() {
  const calls: Array<{ readonly op: string; readonly args: readonly unknown[] }> = [];
  const api = {
    sendChatMessage: async (...args: unknown[]) => { calls.push({ op: "chat", args }); return { id: "run_chat" }; },
    runOnThread: async (...args: unknown[]) => { calls.push({ op: "run", args }); return { id: "run_plain" }; },
    createThread: async (...args: unknown[]) => { calls.push({ op: "thread", args }); return { id: "thread_new", entryId: "support", name: "x" }; },
    listThreads: async () => ({ total: 0, threads: [] })
  } as unknown as StudioClient;
  return { api, calls };
}

const turn = (message: string, after: string | null) => ({ message, history: [], chat: { turn: `turn_${message}`, after } });

describe("a Graph message on a branch other than the newest", () => {
  it("is sent after the reply Graph shows", async () => {
    const { api, calls } = fakeApi();
    await startEntryRun(api, "support", "And when will it arrive?", { kind: "thread", threadId: "thread_1" }, { chat: true, after: "run_b1" });
    expect(calls.map((call) => call.op)).toEqual(["chat"]);
    expect(calls[0]!.args[1]).toEqual({ message: "And when will it arrive?", after: "run_b1" });
  });
  it("starts a new conversation at its top whatever was shown", async () => {
    const { api, calls } = fakeApi();
    await startEntryRun(api, "support", "Hi", { kind: "new-thread", name: "Hi" }, { chat: true, after: "run_b1" });
    expect(calls[1]!.args[1]).toEqual({ message: "Hi", after: null });
  });
  it("is the newest chat reply of the shown branch, past Graph runs that are no message", () => {
    const inputs = new Map<string, unknown>([["run_1", turn("one", null)], ["run_2", "two"], ["run_g", { order: "A-1001" }]]);
    const read = (runId: string) => ({ read: inputs.has(runId), input: inputs.get(runId) });
    expect(shownChatLeaf(["run_1", "run_2", "run_g"], read)).toBe("run_2");
    expect(shownChatLeaf(["run_1"], read)).toBe("run_1");
    expect(shownChatLeaf(["run_g"], read)).toBeNull();
    // Not read yet: nothing is claimed, the server follows the newest reply.
    expect(shownChatLeaf(["run_1", "run_unread"], read)).toBeUndefined();
    expect(shownChatLeaf([], read)).toBeUndefined();
  });
});
