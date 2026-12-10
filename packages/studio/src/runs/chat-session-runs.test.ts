// The adapter (a saved omega chat session record -> a run list item) and the merge by start time that omega serve's run
// list uses for include=chat (chat-session-runs.ts).
import { describe, expect, it } from "vitest";
import type { StudioRunListItem } from "@omega/studio-protocol";
import { chatSessionRun, mergeChatSessionRuns } from "./chat-session-runs.js";

const item = (id: string, createdAt: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: "t", status: "succeeded", createdAt, updatedAt: createdAt, lastCheckpointId: null, threadId: null, entryId: null, project: null
});

describe("chat session runs", () => {
  it("reads a record as omega runs list does: id, times and user turns, and nothing of the transcript", () => {
    const run = chatSessionRun({ createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:01:00.000Z", agent: { instructions: "secret words" },
      metadata: { chatSessionId: "chat-1", transcript: [{ role: "user", content: "q1" }, { role: "assistant", content: "a1" }, { role: "user", content: "q2" }] } });
    expect(run).toEqual({ ...item("chat-1", "2026-11-20T10:00:00.000Z"), workflowId: "omega-chat", traceId: "", updatedAt: "2026-11-20T10:01:00.000Z",
      chatSession: { kind: "chat", source: "cli", turns: 2, command: "omega chat --session chat-1" } });
    expect(JSON.stringify(run)).not.toMatch(/q1|a1|secret/);
    expect(chatSessionRun({ createdAt: "x", updatedAt: "2026-11-20T10:01:00.000Z", metadata: { chatSessionId: "chat-1" } })).toBeUndefined();
    expect(chatSessionRun({ createdAt: "2026-11-20T10:00:00.000Z", updatedAt: "2026-11-20T10:01:00.000Z", metadata: { chatSessionId: "bad id" } })).toBeUndefined();
  });

  it("puts each session among the runs by start time, newest first, keeping the runs' own order", () => {
    const runs = [item("r3", "2026-11-23T00:00:00.000Z"), item("r1", "2026-11-21T00:00:00.000Z")];
    const sessions = [item("c4", "2026-11-24T00:00:00.000Z"), item("c2", "2026-11-22T00:00:00.000Z"), item("c0", "2026-11-20T00:00:00.000Z")];
    expect(mergeChatSessionRuns(runs, sessions).map((run) => run.id)).toEqual(["c4", "r3", "c2", "r1", "c0"]);
    expect(mergeChatSessionRuns(runs, []).map((run) => run.id)).toEqual(["r3", "r1"]);
  });
});
