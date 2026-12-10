// A message sent from an Agent entry's Graph, inside a conversation, goes as the chat's next message (POST
// /threads/{threadId}/chat/messages), so the server gives the agent the conversation's earlier messages (chat/send.ts
// turnInput). Any other input starts a fresh run: Graph says so before Run, and Chat says so on that turn's row.
import type { StudioClient } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { Composer } from "../input/Composer.js";
import { Transcript } from "../chat/Transcript.js";
import { startEntryRun } from "./run-target.js";

const FRESH = "This run starts fresh: it does not see the conversation's earlier messages";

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

describe("a message sent from an Agent entry's Graph", () => {
  it("goes as the conversation's next chat message, so the agent is given the earlier messages", async () => {
    const { api, calls } = fakeApi();
    const started = await startEntryRun(api, "support", "And when will it arrive?", { kind: "thread", threadId: "thread_1" },
      { chat: true, preset: null, model: "fake/one", project: "Support evals" });
    expect(calls.map((call) => call.op)).toEqual(["chat"]);
    const [thread, body, init] = calls[0]!.args as [string, Record<string, unknown>, unknown];
    expect(thread).toBe("thread_1");
    // No `after`: the server follows the conversation's newest reply and builds the turn's history from it.
    expect(body).toEqual({ message: "And when will it arrive?", preset: null, model: "fake/one", project: "Support evals" });
    expect(init).toEqual({ background: true });
    expect(started).toEqual({ run: { id: "run_chat" }, threadId: "thread_1" });
  });
  it("starts a new conversation at its top when there is none yet", async () => {
    const { api, calls } = fakeApi();
    await startEntryRun(api, "support", "Where is my order?", { kind: "new-thread", name: "Where is my order?" }, { chat: true });
    expect(calls.map((call) => call.op)).toEqual(["thread", "chat"]);
    expect(calls[1]!.args[1]).toEqual({ message: "Where is my order?", after: null });
  });
  it("keeps a run with other input (advanced JSON) a run, which starts fresh", async () => {
    const { api, calls } = fakeApi();
    await startEntryRun(api, "support", { order: "A-1001" }, { kind: "thread", threadId: "thread_1" }, { chat: true });
    expect(calls.map((call) => call.op)).toEqual(["run"]);
  });
});

describe("a Graph run that cannot see the conversation", () => {
  const composer = (lastInput: unknown, earlierMessages: boolean) => renderToStaticMarkup(
    <Composer entryId="support" agent="Support" schema={null} lastInput={lastInput} phase={{ kind: "idle" }} busy={false} problem={undefined}
      onSend={() => undefined} onCancel={() => undefined} onContinue={() => undefined} earlierMessages={earlierMessages} />
  ).replaceAll("&#x27;", "'");
  it("says so in Graph before Run, only when the conversation has earlier messages", () => {
    expect(composer({ order: "A-1001" }, true)).toContain(FRESH);
    expect(composer({ order: "A-1001" }, false)).not.toContain(FRESH);
    // A message goes with the earlier messages: nothing to warn about.
    expect(composer("Where is my order?", true)).not.toContain(FRESH);
  });

  const user = (turn: string, text: string) => ({ role: "user", turn, text }) as unknown as StudioChatMessage;
  const agent = (turn: string, runId: string) => ({ role: "agent", turn, runId, status: "succeeded", text: "ok", toolCalls: [], error: null }) as unknown as StudioChatMessage;
  const messages = [user("t1", "one"), agent("t1", "run_1"), user("t2", "two"), agent("t2", "run_2")];
  const times = new Map([["run_1", "2026-11-24T10:00:00Z"], ["run_2", "2026-11-24T10:10:00Z"]]);
  const transcript = (extra: Record<string, unknown>) => renderToStaticMarkup(
    <Transcript messages={messages} navigation={[]} title="Support" loading={false} showTools={false} actions={false}
      onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} runTimes={times} {...extra} />
  );
  it("says on its turn in Chat that it did not see the earlier messages", () => {
    const later = transcript({ startedInGraph: new Set(["run_2"]) });
    expect(later).toContain("It did not see the earlier messages");
    // The first turn had no earlier messages to see.
    expect(transcript({ startedInGraph: new Set(["run_1"]) })).not.toContain("did not see the earlier messages");
  });
  it("says on a Graph-run row in Chat that it did not see the earlier messages", () => {
    const graphRuns = [{ id: "run_g", createdAt: "2026-11-24T10:05:00Z", summary: "order A-1001", result: "Result: shipped" }];
    expect(transcript({ graphRuns })).toContain("It did not see the earlier messages");
    const first = [{ id: "run_g", createdAt: "2026-11-24T09:00:00Z", summary: "order A-1001", result: "Result: shipped" }];
    expect(transcript({ graphRuns: first })).not.toContain("did not see the earlier messages");
  });
});
