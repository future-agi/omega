// What the chat page shows: one concern, pure. The server's chat view is the truth; while a reply is being
// written, the frames of its run stream add the text and tool calls as they arrive (`workflow.model.stream`
// events: the content lane's redacted text, the chat adapter's tool calls). A model turn that streams after a
// tool call starts its text again, as the stored answer does. A reply that waits `queued` (under the server's
// run limit) is followed too: its stream gives the run's events once it starts, and its message then reads
// running. Once the run ends the page reads the view again.

import {
  studioChatStreamPieceOf, type StudioChatAgentMessage, type StudioChatMessage, type StudioChatToolCall, type StudioChatView,
  type StudioRunStatus, type StudioSseFrame
} from "@omega/studio-protocol/client";
import { alignToolCalls, applyToolEvent, chatToolKey, withAskCollections, withStreamTools, type ChatStreamToolCall } from "./chat-asks.js";

/** A reply as its stream has given it so far. */
export interface LiveReply {
  readonly runId: string;
  readonly text: string;
  /** The model turn the text belongs to. */
  readonly turn: number;
  readonly toolCalls: readonly StudioChatToolCall[];
  readonly plannedToolKeys?: ReadonlySet<string>;
  /**
   * The tool calls the run's `studio.tool.*` events told of so far (an ask's wait, outcome, result and the ask it
   * collected among them); absent before any.
   */
  readonly tools?: readonly ChatStreamToolCall[];
  /** Set by the run's first event: a reply the view read as `queued` has started since. */
  readonly started?: true;
  /** Set by the stream's end frame. */
  readonly ended?: StudioRunStatus;
}

export function liveReply(runId: string): LiveReply {
  return { runId, text: "", turn: -1, toolCalls: [] };
}

/** One frame of the reply's run stream applied to what it showed before. */
export function applyChatFrame(live: LiveReply, frame: Pick<StudioSseFrame, "event" | "data"> & Partial<Pick<StudioSseFrame, "id">>): LiveReply {
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(frame.data) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return live;
    data = parsed as Record<string, unknown>;
  } catch { return live; }
  if (data.kind === "studio.end" && typeof data.status === "string") return { ...live, ended: data.status as StudioRunStatus };
  // The stream's own frames (`studio.*`: the replay marker, an error) say nothing of the run; any other is its event.
  if (live.started === undefined && typeof data.kind === "string" && !data.kind.startsWith("studio.")) live = { ...live, started: true };
  // A tool call's start and end: where an ask stands (chat-asks.ts).
  if (typeof data.kind === "string" && data.kind.startsWith("studio.tool.")) {
    const tools = applyToolEvent(live.tools ?? [], data, frame.id === undefined);
    return tools === live.tools ? live : { ...live, tools };
  }
  const piece = studioChatStreamPieceOf(data);
  if (piece === undefined) return live;
  if ("toolCall" in piece) {
    const { id, name } = piece.toolCall;
    const key = JSON.stringify([data.nodeId ?? null, data.runtimeRunId ?? null, data.turn ?? null, id, name]);
    if (typeof data.turn === "number" && live.plannedToolKeys?.has(key)) return live;
    const plannedToolKeys = new Set(live.plannedToolKeys).add(key);
    return { ...live, plannedToolKeys, toolCalls: [...live.toolCalls, { ...piece.toolCall, ok: null, result: null, error: null }] };
  }
  const turn = typeof data.turn === "number" ? data.turn : live.turn;
  return turn === live.turn ? { ...live, text: live.text + piece.delta } : { ...live, turn, text: piece.delta };
}

/** Fold live events into the current reply and apply collected outcomes across turns. */
export function withLiveReply(messages: readonly StudioChatMessage[], live: LiveReply | undefined): readonly StudioChatMessage[] {
  if (live === undefined) return messages;
  const tools = live.tools ?? [];
  let active = -1;
  const replies = messages.map((message, index) => {
    if (message.role !== "agent" || message.runId !== live.runId ||
        (message.status !== "running" && !(message.status === "queued" && live.started === true && live.ended === undefined))) return message;
    active = index;
    return { ...message, status: "running" as const, text: live.text.length >= message.text.length ? live.text : message.text,
      toolCalls: withStreamTools(mergedCalls(live.toolCalls, message.toolCalls), tools) };
  });
  if (!tools.some((call) => call.collects !== undefined)) return replies;
  const groups = replies.map((message) => message.role === "agent" ? message.toolCalls : []);
  if (active < 0) {
    // Live calls still count when checking the ambiguity of a legacy marker before its reply is displayed.
    active = replies.findIndex((message) => message.role === "agent" && message.runId === live.runId);
    if (active < 0) groups[active = groups.length] = withStreamTools(live.toolCalls, tools);
  }
  const collected = withAskCollections(groups, active, tools);
  return replies.map((message, index) => {
    if (message.role !== "agent" || (index === active && message.status !== "running")) return message;
    const toolCalls = collected[index]!;
    return toolCalls.every((call, at) => call === message.toolCalls[at]) ? message : { ...message, toolCalls };
  });
}

/** Earlier replies whose calls settled in the live projection, in transcript order. */
export function crossTurnCollects(messages: readonly StudioChatMessage[], live: LiveReply | undefined): readonly string[] {
  if (live === undefined || !live.tools?.some((call) => call.collects !== undefined)) return [];
  const shown = withLiveReply(messages, live);
  return messages.flatMap((message, index) => message.role === "agent" && message.runId !== live.runId && shown[index] !== message ? [message.runId] : []);
}

/** Merge overlapping snapshots of the current reply without losing repeated provider IDs. */
function mergedCalls(live: readonly StudioChatToolCall[], read: readonly StudioChatToolCall[]): readonly StudioChatToolCall[] {
  const [first, second] = live.length >= read.length ? [live, read] : [read, live];
  const key = (call: StudioChatToolCall) => chatToolKey(call.id, call.name);
  const { matches, extra } = alignToolCalls(first, second, key, key);
  const fromRead = first === read;
  const merged = first.map((call, index) => {
    const other = matches[index];
    if (other === undefined) return call;
    const [streamed, viewed] = fromRead ? [other, call] : [call, other];
    const ask = streamed.ask ?? viewed.ask;
    return {
      ...viewed, ...streamed, arguments: streamed.arguments ?? viewed.arguments, ok: streamed.ok ?? viewed.ok, result: streamed.result ?? viewed.result,
      error: streamed.error ?? viewed.error, ...(ask === undefined ? {} : { ask })
    };
  });
  return [...merged, ...extra];
}

/** The reply the page should follow: the thread's run that executes or waits to start (on any branch). */
export function followedRun(view: StudioChatView | undefined): string | undefined {
  if (view?.activeRunId === null || view?.activeRunId === undefined) return undefined;
  return view.activeRunId;
}

/**
 * A reply a write just started (send, edit, retry): its thread, its run (from the write's answer) and the number of
 * the first view read issued after the write.
 */
export interface StartedReply {
  readonly thread: string;
  readonly run: string;
  readonly after: number;
}

/**
 * The reply the page follows: the view's active one; until the view read after a write is in, the reply that write
 * started, from the write's own answer. So a reply's first words are followed as they arrive, not after one more read
 * (on a cold omega dev that read takes half a second, about all of a short reply).
 */
export function replyToFollow(view: StudioChatView | undefined, threadId: string | undefined, started: StartedReply | undefined): string | undefined {
  return followedRun(view) ?? (started !== undefined && started.thread === threadId ? started.run : undefined);
}

/** What view read number `read` leaves of a started reply: nothing once a read issued after the write is in. */
export function afterViewRead(started: StartedReply | undefined, read: number): StartedReply | undefined {
  return started !== undefined && read >= started.after ? undefined : started;
}

/** The reply the next message follows: the end of the branch shown, or null to start at the top. */
export function sendAfter(view: StudioChatView | undefined): string | null {
  return view?.leaf ?? null;
}

/** Whether the thread is writing a reply now (on any branch): a new message must wait. */
export function isAnswering(view: StudioChatView | undefined, live: LiveReply | undefined): boolean {
  return view?.activeRunId !== null && view?.activeRunId !== undefined && live?.ended === undefined;
}

/**
 * Whether a reply is under way for a new message to wait on: the view's active reply (isAnswering), or the reply this
 * page follows whose stream has not ended, including one a send started before the next view read names it.
 */
export function isReplyUnderWay(view: StudioChatView | undefined, live: LiveReply | undefined): boolean {
  return isAnswering(view, live) || (live !== undefined && live.ended === undefined);
}

export type AgentMessage = StudioChatAgentMessage;
