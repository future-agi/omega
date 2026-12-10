// The chat page's pure parts: a reply's stream frames become its text and tool calls (a model turn after a
// tool call starts the text again), the live reply replaces only its own running message, the page knows
// when the thread is answering, and an agent entry's graph mode lives in the URL.
import { describe, expect, it } from "vitest";
import type { StudioChatMessage, StudioChatView } from "@omega/studio-protocol/client";
import { parseRoute, routeHash } from "../router/routes.js";
import { afterViewRead, applyChatFrame, isAnswering, liveReply, replyToFollow, withLiveReply, type StartedReply } from "./chat-model.js";
import { modeRoute } from "./ChatScreen.js";

const frame = (data: unknown) => ({ event: "workflow.model.stream", data: JSON.stringify(data) });
// A delta as the run stream gives it: the content lane's (redacted) text on core's event.
const delta = (text: string, turn = 1, kind = "model.stream.delta") =>
  frame({ kind: "workflow.model.stream", turn, modelStream: { kind, content: { length: text.length }, text }, metadata: { agentId: "a" } });

describe("chat on the page", () => {
  it("adds streamed words, keeps tool calls once, restarts the text on a new model turn, and notes the end", () => {
    let live = liveReply("run_1");
    for (const text of ["Hello ", "there"]) live = applyChatFrame(live, delta(text));
    expect(live.text).toBe("Hello there");
    const call = frame({ kind: "workflow.model.stream", turn: 1, metadata: { chat: { toolCall: { id: "c1", name: "lookup", arguments: { a: 1 } } } } });
    live = applyChatFrame(applyChatFrame(live, call), call);
    expect(live.toolCalls).toEqual([{ id: "c1", name: "lookup", arguments: { a: 1 }, ok: null, result: null, error: null }]);
    live = applyChatFrame(live, delta("Found it", 2));
    expect(live.text).toBe("Found it");
    // Core's own stream event (lengths only), other events and junk change nothing.
    expect(applyChatFrame(live, frame({ kind: "workflow.model.stream", modelStream: { content: { length: 4 } } }))).toBe(live);
    expect(applyChatFrame(live, { event: "x", data: "not json" })).toBe(live);
    expect(applyChatFrame(live, frame({ kind: "studio.end", runId: "run_1", status: "cancelled" })).ended).toBe("cancelled");
  });

  it("reads the text from the content lane only: a completed answer's released tail is added, a copy in metadata.chat is not", () => {
    let live = liveReply("run_1");
    // The redaction held a possible secret's start back; the answer's `completed` releases it, redacted.
    for (const text of ["Say ", "[redacted] now"]) live = applyChatFrame(live, delta(text, 1, text === "Say " ? "model.stream.delta" : "model.stream.completed"));
    expect(live.text).toBe("Say [redacted] now");
    // A raw copy of streamed text outside the lane (what the chat adapter used to write) is never shown.
    const copy = frame({ kind: "workflow.model.stream", turn: 1, modelStream: { kind: "model.stream.delta" }, metadata: { chat: { delta: "alpha bravo" } } });
    expect(applyChatFrame(live, copy)).toBe(live);
    // After a failure the lane sends empty text; with the lane off there is none: nothing changes either way.
    expect(applyChatFrame(live, delta(""))).toBe(live);
    expect(applyChatFrame(live, frame({ kind: "workflow.model.stream", turn: 1, modelStream: { kind: "model.stream.delta", content: { length: 3 } } }))).toBe(live);
  });

  it("puts the live text in place of its running message only, and is answering while the thread has an active run", () => {
    const messages: StudioChatMessage[] = [
      { role: "user", turn: "t1", text: "hi" },
      { role: "agent", turn: "t1", runId: "run_1", status: "running", text: "", error: null, toolCalls: [] }
    ];
    const live = applyChatFrame(liveReply("run_1"), delta("Hel"));
    expect(withLiveReply(messages, live)[1]).toMatchObject({ text: "Hel" });
    expect(withLiveReply(messages, applyChatFrame(liveReply("run_2"), delta("x")))).toEqual(messages);
    const done = [{ ...messages[1]!, status: "succeeded" as const, text: "Hello" }];
    expect(withLiveReply(done, live)).toEqual(done);
    const view = { activeRunId: "run_1" } as StudioChatView;
    expect(isAnswering(view, live)).toBe(true);
    expect(isAnswering(view, { ...live, ended: "succeeded" })).toBe(false);
    expect(isAnswering({ activeRunId: null } as StudioChatView, undefined)).toBe(false);
  });

  it("fake-detector: a reply that waits queued is answering, and once its run starts its message shows running with the streamed text", () => {
    const queued: StudioChatMessage[] = [
      { role: "user", turn: "t1", text: "hi" },
      { role: "agent", turn: "t1", runId: "run_1", status: "queued", text: "", error: null, toolCalls: [] }
    ];
    const view = { activeRunId: "run_1" } as StudioChatView;
    // Following a queued run: the stream's replay marker comes at once, the run's own events only once it starts.
    const replayed = { kind: "studio.replayed", runId: "run_1", threadId: null, lastEventId: null };
    const waiting = applyChatFrame(liveReply("run_1"), { event: "studio.replayed", data: JSON.stringify(replayed) });
    expect(isAnswering(view, waiting)).toBe(true);
    expect(withLiveReply(queued, waiting)).toEqual(queued);
    const begun = applyChatFrame(waiting, frame({ kind: "workflow.run.started", runId: "run_1" }));
    expect(withLiveReply(queued, begun)[1]).toMatchObject({ status: "running", text: "" });
    expect(withLiveReply(queued, applyChatFrame(begun, delta("Hel")))[1]).toMatchObject({ status: "running", text: "Hel" });
    // Another run's frames never start this message; a reply cancelled before it started stays as the view says.
    expect(withLiveReply(queued, applyChatFrame(liveReply("run_2"), delta("x")))).toEqual(queued);
    const cancelled = applyChatFrame(waiting, frame({ kind: "studio.end", runId: "run_1", status: "cancelled" }));
    expect(withLiveReply(queued, cancelled)).toEqual(queued);
    expect(isAnswering(view, cancelled)).toBe(false);
  });

  // S1 fix round (Firefox chat.spec, first send on a cold omega dev): the page followed a reply only once the view read
  // after the send was in, which took half a second, so a short reply arrived as one block. It now follows the run the
  // write's answer named at once, and hands over to the view as soon as a read issued after the write is in.
  it("follows the reply a write started from the write's answer, until a view read issued after it is in", () => {
    const started: StartedReply = { thread: "thread_1", run: "run_new", after: 4 };
    const idle = { activeRunId: null } as unknown as StudioChatView;
    const busy = { activeRunId: "run_new" } as unknown as StudioChatView;
    // Before any view (a first message), or with the view from before the send: the started reply is followed.
    expect(replyToFollow(undefined, "thread_1", started)).toBe("run_new");
    expect(replyToFollow(idle, "thread_1", started)).toBe("run_new");
    // Only on its own thread: a page that moved to another thread follows nothing of it.
    expect(replyToFollow(undefined, "thread_2", started)).toBeUndefined();
    expect(replyToFollow(undefined, undefined, started)).toBeUndefined();
    // The view says which reply is active: it wins (the same run, so the stream already open goes on).
    expect(replyToFollow(busy, "thread_1", started)).toBe("run_new");
    expect(replyToFollow({ activeRunId: "run_other" } as unknown as StudioChatView, "thread_1", started)).toBe("run_other");
    // A read issued before the write (number 3) leaves the started reply; one issued after (4 or later) ends it.
    expect(afterViewRead(started, 3)).toBe(started);
    expect(afterViewRead(started, 4)).toBeUndefined();
    expect(afterViewRead(started, 9)).toBeUndefined();
    expect(afterViewRead(undefined, 9)).toBeUndefined();
    // After that read: a reply already done by then is not followed again (the view holds its whole text).
    expect(replyToFollow(idle, "thread_1", afterViewRead(started, 4))).toBeUndefined();
    expect(replyToFollow(undefined, "thread_1", undefined)).toBeUndefined();
  });

  it("keeps graph mode in the URL and leaves it with the run kept as the chat's leaf", () => {
    const route = parseRoute("#/t/thread_1?run=run_2&view=graph");
    expect(route).toEqual({ kind: "thread", threadId: "thread_1", runId: "run_2", xray: 0, view: "graph" });
    expect(routeHash(route)).toBe("#/t/thread_1?run=run_2&view=graph");
    expect(parseRoute("#/t/thread_1?view=chat")).toEqual({ kind: "thread", threadId: "thread_1", runId: undefined, xray: 0 });
    const graph = route as Extract<typeof route, { kind: "thread" }>;
    expect(routeHash(modeRoute({ ...graph, nodeId: "support" }, false))).toBe("#/t/thread_1?run=run_2");
    expect(routeHash(modeRoute({ kind: "entry", entryId: "support", runId: undefined, xray: 0 }, true))).toBe("#/e/support?view=graph");
  });
});
