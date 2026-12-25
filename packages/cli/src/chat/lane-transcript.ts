import type { JsonObject, Message } from "@omega/core";
import { ownCopy, ownField } from "../own-fields.js";

export const CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL = "omega-chat-background-lane-transcript/v1";
export const LANE_TRANSCRIPT_LIMITS = {
  maxMessages: 160,
  maxMessageChars: 8_000,
  maxToolResultChars: 4_000,
  maxTotalChars: 64_000,
  maxToolArgsChars: 4_000,
} as const;

export interface ChatBackgroundLaneTranscriptToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonObject;
}

export interface ChatBackgroundLaneTranscriptMessage {
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly name?: string;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly ChatBackgroundLaneTranscriptToolCall[];
}

export interface ChatBackgroundLaneTranscript {
  readonly protocol: typeof CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL;
  readonly messages: readonly ChatBackgroundLaneTranscriptMessage[];
  readonly attempts: number;
  readonly capturedAt: string;
  readonly truncated?: { readonly droppedMessages: number; readonly clippedMessages: number };
}

export interface CaptureLaneTranscriptInput {
  readonly messages: readonly Message[];
  readonly prompt: string;
  readonly carriedCount: number;
  readonly attempts: number;
  readonly now?: () => string;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function clip(text: string, max: number): { readonly text: string; readonly clipped: boolean } {
  if (text.length <= max) return { text, clipped: false };
  return { text: `${textStart(text, max)}\n[clipped ${text.length - max} chars]`, clipped: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipArguments(args: JsonObject): JsonObject {
  let serialized: string;
  try {
    serialized = JSON.stringify(args);
  } catch {
    return {};
  }
  if (serialized.length <= LANE_TRANSCRIPT_LIMITS.maxToolArgsChars) return args;
  return { omegaClippedArguments: `${textStart(serialized, LANE_TRANSCRIPT_LIMITS.maxToolArgsChars)}…` };
}

function toTranscriptMessage(message: Message): { readonly message: ChatBackgroundLaneTranscriptMessage; readonly clipped: boolean } | undefined {
  if (message.role !== "user" && message.role !== "assistant" && message.role !== "tool") return undefined;
  const text = contentText(message.content);
  const limited = clip(text, message.role === "tool" ? LANE_TRANSCRIPT_LIMITS.maxToolResultChars : LANE_TRANSCRIPT_LIMITS.maxMessageChars);
  const toolCalls = message.role === "assistant" && message.toolCalls !== undefined && message.toolCalls.length > 0
    ? message.toolCalls.map((call) => ({ id: call.id, name: String(call.name), arguments: clipArguments(call.arguments) }))
    : undefined;
  return {
    message: {
      role: message.role,
      content: limited.text,
      ...(message.name !== undefined ? { name: message.name } : {}),
      ...(message.role === "tool" && message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      ...(toolCalls !== undefined ? { toolCalls } : {}),
    },
    clipped: limited.clipped,
  };
}

/** Text of a core message; non-text parts are dropped (the same rule as `contentToText`). */
function contentText(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** Groups: an assistant tool-call message with its following tool results, or one lone message. */
function groupMessages(messages: readonly ChatBackgroundLaneTranscriptMessage[]): ChatBackgroundLaneTranscriptMessage[][] {
  const groups: ChatBackgroundLaneTranscriptMessage[][] = [];
  for (const message of messages) {
    const last = groups.at(-1);
    if (message.role === "tool" && last !== undefined && (last[0]?.toolCalls?.length ?? 0) > 0) {
      last.push(message);
    } else {
      groups.push([message]);
    }
  }
  return groups;
}

function charCount(messages: readonly ChatBackgroundLaneTranscriptMessage[]): number {
  return messages.reduce(
    (sum, message) => sum + message.content.length + (message.toolCalls === undefined ? 0 : JSON.stringify(message.toolCalls).length),
    0,
  );
}

/** Keeps messages[0] (the lane prompt) and drops the oldest whole groups past the message and char caps. */
function enforceCaps(messages: readonly ChatBackgroundLaneTranscriptMessage[]): {
  readonly messages: ChatBackgroundLaneTranscriptMessage[];
  readonly dropped: number;
} {
  if (messages.length === 0) return { messages: [], dropped: 0 };
  const head = messages[0]!;
  const groups = groupMessages(messages.slice(1));
  let count = messages.length;
  let chars = charCount(messages);
  let dropped = 0;
  while (groups.length > 0 && (count > LANE_TRANSCRIPT_LIMITS.maxMessages || chars > LANE_TRANSCRIPT_LIMITS.maxTotalChars)) {
    const group = groups.shift()!;
    count -= group.length;
    chars -= charCount(group);
    dropped += group.length;
  }
  // An orphan tool message (no preceding tool call kept) is never replayed.
  const kept = groups.flat();
  const firstNonTool = kept.findIndex((message) => message.role !== "tool");
  const orphanTools = firstNonTool < 0 ? kept.length : firstNonTool;
  return { messages: [head, ...kept.slice(orphanTools)], dropped: dropped + orphanTools };
}

export function captureLaneTranscript(input: CaptureLaneTranscriptInput): ChatBackgroundLaneTranscript {
  let start = 0;
  while (start < input.messages.length && (input.messages[start]!.role === "system" || input.messages[start]!.role === "developer")) {
    start += 1;
  }
  start += Math.max(0, input.carriedCount);
  let own = input.messages.slice(start);
  const first = own[0];
  if (first === undefined || first.role !== "user" || contentText(first.content) !== input.prompt) {
    // The runtime may compact `messages` in place: find the lane prompt again, else keep what is not system.
    let promptIndex = -1;
    for (let index = input.messages.length - 1; index >= 0; index -= 1) {
      const message = input.messages[index]!;
      if (message.role === "user" && contentText(message.content) === input.prompt) {
        promptIndex = index;
        break;
      }
    }
    own = promptIndex >= 0
      ? input.messages.slice(promptIndex)
      : input.messages.filter((message) => message.role !== "system" && message.role !== "developer");
  }
  let clipped = 0;
  const mapped: ChatBackgroundLaneTranscriptMessage[] = [];
  for (const message of own) {
    const converted = toTranscriptMessage(message);
    if (converted === undefined) continue;
    if (converted.clipped) clipped += 1;
    mapped.push(converted.message);
  }
  const capped = enforceCaps(mapped);
  return {
    protocol: CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL,
    messages: capped.messages,
    attempts: Math.max(1, Math.floor(input.attempts)),
    capturedAt: (input.now ?? (() => new Date().toISOString()))(),
    ...(capped.dropped > 0 || clipped > 0 ? { truncated: { droppedMessages: capped.dropped, clippedMessages: clipped } } : {}),
  };
}

// Each parser reads a persisted record's own fields only, on a null-prototype copy (ownCopy): an inherited field (a
// polluted Object.prototype) would otherwise become part of the history a continued lane replays, such as a tool call,
// its arguments or a tool name.
function parseToolCall(value: unknown): ChatBackgroundLaneTranscriptToolCall | undefined {
  if (!isRecord(value)) return undefined;
  const own = ownCopy(value);
  if (typeof own.id !== "string" || typeof own.name !== "string") return undefined;
  const args = own.arguments;
  if (!isRecord(args)) return undefined;
  return { id: own.id.slice(0, 200), name: own.name.slice(0, 200), arguments: clipArguments(args as JsonObject) };
}

const CLIP_MARKER = /^\n\[clipped \d{1,16} chars\]$/;

/** The per-message cap on load: content capture already clipped (max chars plus its marker) is kept as is. */
function reclip(text: string, max: number): { readonly text: string; readonly clipped: boolean } {
  if (text.length <= max || CLIP_MARKER.test(text.slice(max))) return { text, clipped: false };
  return clip(text, max);
}

function parseMessage(value: unknown): { readonly message: ChatBackgroundLaneTranscriptMessage; readonly clipped: boolean } | undefined {
  if (!isRecord(value)) return undefined;
  const own = ownCopy(value);
  const role = own.role;
  if ((role !== "user" && role !== "assistant" && role !== "tool") || typeof own.content !== "string") return undefined;
  const max = role === "tool" ? LANE_TRANSCRIPT_LIMITS.maxToolResultChars : LANE_TRANSCRIPT_LIMITS.maxMessageChars;
  const toolCalls = role === "assistant" && Array.isArray(own.toolCalls)
    ? own.toolCalls.slice(0, 64).map(parseToolCall).filter((call): call is ChatBackgroundLaneTranscriptToolCall => call !== undefined)
    : undefined;
  const content = reclip(own.content, max);
  return {
    message: {
      role,
      content: content.text,
      ...(typeof own.name === "string" ? { name: textStart(own.name, 200) } : {}),
      ...(role === "tool" && typeof own.toolCallId === "string" ? { toolCallId: own.toolCallId.slice(0, 200) } : {}),
      ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
    },
    clipped: content.clipped,
  };
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Whitelists a persisted transcript and re-applies the capture caps (per message, message count and total chars,
 * keeping the lane prompt and the newest whole groups); anything malformed is dropped.
 */
export function parseLaneTranscript(value: unknown): ChatBackgroundLaneTranscript | undefined {
  if (!isRecord(value)) return undefined;
  const own = ownCopy(value);
  if (own.protocol !== CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL || !Array.isArray(own.messages)) return undefined;
  const attempts = nonNegativeInt(own.attempts);
  if (attempts === undefined || typeof own.capturedAt !== "string") return undefined;
  const raw: readonly unknown[] = own.messages;
  // Only the head and the newest entries can survive the count cap, so the rest is not parsed.
  const candidates = raw.length > LANE_TRANSCRIPT_LIMITS.maxMessages
    ? [raw[0], ...raw.slice(raw.length - (LANE_TRANSCRIPT_LIMITS.maxMessages - 1))]
    : raw;
  let loadClipped = 0;
  const parsed: ChatBackgroundLaneTranscriptMessage[] = [];
  for (const entry of candidates) {
    const message = parseMessage(entry);
    if (message === undefined) continue;
    if (message.clipped) loadClipped += 1;
    parsed.push(message.message);
  }
  const capped = enforceCaps(parsed);
  const messages = capped.messages;
  // Cap drops are recorded; a malformed entry is dropped silently, as before.
  const loadDropped = raw.length - candidates.length + capped.dropped;
  const truncatedRaw = isRecord(own.truncated) ? ownCopy(own.truncated) : undefined;
  const persistedDropped = nonNegativeInt(truncatedRaw?.droppedMessages);
  const persistedClipped = nonNegativeInt(truncatedRaw?.clippedMessages);
  const truncated: Mutable<NonNullable<ChatBackgroundLaneTranscript["truncated"]>> | undefined =
    persistedDropped !== undefined || persistedClipped !== undefined || loadDropped > 0 || loadClipped > 0
      ? {
          droppedMessages: Math.min(Number.MAX_SAFE_INTEGER, (persistedDropped ?? 0) + loadDropped),
          clippedMessages: Math.min(Number.MAX_SAFE_INTEGER, (persistedClipped ?? 0) + loadClipped),
        }
      : undefined;
  return {
    protocol: CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL,
    messages,
    attempts: Math.max(1, attempts),
    capturedAt: own.capturedAt.slice(0, 64),
    ...(truncated !== undefined ? { truncated } : {}),
  };
}

/** The transcript as core history messages, ready to seed a continued run. */
export function laneTranscriptToHistory(transcript: ChatBackgroundLaneTranscript): Message[] {
  // Own fields only: an optional field a message lacks must not be answered by a polluted Object.prototype.
  return transcript.messages.map((message) => {
    const name = ownField(message, "name");
    const toolCallId = ownField(message, "toolCallId");
    const toolCalls = ownField(message, "toolCalls");
    return {
      role: message.role,
      content: message.content,
      ...(name !== undefined ? { name } : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      ...(toolCalls !== undefined
        ? { toolCalls: toolCalls.map((call) => ({ id: call.id, name: call.name, arguments: call.arguments })) }
        : {}),
    };
  });
}

/** A record persisted before transcripts existed: the task as the prompt, the result (or error) as the answer. */
export function legacyLaneTranscript(task: {
  readonly task: string;
  readonly result?: string;
  readonly error?: string;
  readonly completedAt?: string;
}): ChatBackgroundLaneTranscript {
  const result = ownField(task, "result");
  const error = ownField(task, "error");
  const completedAt = ownField(task, "completedAt");
  const answer = result !== undefined && result.length > 0
    ? result
    : error !== undefined && error.length > 0
      ? `The lane stopped with an error: ${error}`
      : undefined;
  return {
    protocol: CHAT_BACKGROUND_LANE_TRANSCRIPT_PROTOCOL,
    messages: [
      { role: "user", content: clip(task.task, LANE_TRANSCRIPT_LIMITS.maxMessageChars).text },
      ...(answer !== undefined ? [{ role: "assistant" as const, content: clip(answer, LANE_TRANSCRIPT_LIMITS.maxMessageChars).text }] : []),
    ],
    attempts: 1,
    capturedAt: completedAt ?? new Date(0).toISOString(),
  };
}
import { textStart } from "../society/text-start.js";
