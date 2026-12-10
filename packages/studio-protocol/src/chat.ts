// Chat with an agent entry: one concern, the shapes. For a Studio-built chat turn, the chat routes build the
// input from the thread's runs: the user's message, its history as model messages, and the turn's place in
// the tree (`chat.turn`, `chat.after`). A LangGraph graph's MessagesState is client-writable through thread
// state updates or run inputs; the server-built history rule does not cover it. An edit branches after the
// same reply; a retry is another attempt of the same turn. Each read derives the transcript from the thread's
// runs; `transcriptHash` covers the transcript, not the navigation around it.
//
// Browser-safe: types and parsers only.

import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { StudioProtocolError } from "./errors.js";
import type { JsonObject, JsonValue } from "./json.js";
import type { StudioAskOutcome, StudioAskWait } from "./calls.js";
import type { StudioRunStatus } from "./run.js";
import { parseStudioPresetRef, type StudioPresetRef, type StudioRunPreset } from "./presets.js";
import { parseStudioRunProjectRef } from "./project.js";
import { parseStudioReasoningEffort, parseStudioRunModel, type StudioReasoningEffort } from "./run-model.js";

export const STUDIO_CHAT_PROTOCOL = "studio-chat/1";
/** The longest message a chat turn takes, in characters. */
export const STUDIO_CHAT_MESSAGE_LIMIT = 32_000;

/** The image types a chat message carries. */
export const STUDIO_CHAT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** One of the image types a chat message carries. */
export type StudioChatImageType = (typeof STUDIO_CHAT_IMAGE_TYPES)[number];
/** The most images one message carries. */
export const STUDIO_CHAT_IMAGES_MAX = 4;
/** All images of one message, decoded, at most this many bytes (keeps the bridge's run request under its 1 MiB cap). */
export const STUDIO_CHAT_IMAGES_LIMIT_BYTES = 524_288;
/** A send's body read: its images as base64, its message JSON-escaped, and room for the rest. */
export const STUDIO_CHAT_SEND_BODY_BYTES = 4 * Math.ceil(STUDIO_CHAT_IMAGES_LIMIT_BYTES / 3) + 6 * STUDIO_CHAT_MESSAGE_LIMIT + 16_384;

/** One image of a message: its type and its bytes as base64 (no `data:` prefix). */
export interface StudioChatImage {
  readonly mediaType: StudioChatImageType;
  readonly data: string;
}

/** One earlier message of the conversation, as the agent is given it. */
export interface StudioChatHistoryMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** Where a turn sits: its id (shared by every attempt) and the reply (run id) it follows; null at the start. */
export interface StudioChatPosition {
  readonly turn: string;
  readonly after: string | null;
}

/**
 * The input of a Studio-built chat turn. The chat routes build its history from the thread's runs, including on retry
 * or rerun. A thread or stateless run request, batch item, cron firing or experiment row whose `input` reads as a
 * chat turn is refused with `400 invalid_request` (`details.field` is `"input"`) before it starts. A fork that edits a
 * reply's recorded step edits the thread itself (fork.ts), and later turns are given the edited reply.
 * A LangGraph graph's thread state (`MessagesState`) is client-writable through thread state updates or run inputs;
 * the server-built history rule does not cover it.
 */
export interface StudioChatTurnInput {
  readonly message: string;
  readonly history: readonly StudioChatHistoryMessage[];
  readonly chat: StudioChatPosition;
}

/**
 * `POST /threads/{threadId}/chat/messages`: say something after a reply (default: the thread's newest one).
 * Unknown fields, including `history`, get `400 invalid_request` before the run starts.
 * For Studio-built chat turns, the server gives the agent the conversation to that reply from the thread's runs.
 * LangGraph `MessagesState` is the graph's own thread state, which clients can write through state updates or run inputs.
 */
export interface StudioChatSendRequest {
  readonly message: string;
  readonly model?: string;
  /** The run's reasoning effort, as on a run request (thread.ts): sent as its `modelSettings.reasoningEffort`. */
  readonly reasoningEffort?: StudioReasoningEffort;
  /** The reply (its run id) this message follows; null starts a new conversation at the top. */
  readonly after?: string | null;
  /** The run preset the reply runs with (presets.ts); null: the agent as written; absent: the entry's default preset. */
  readonly preset?: StudioPresetRef | null;
  /** Up to 4 images sent with the message (a LangGraph MessagesState chat only). */
  readonly images?: readonly StudioChatImage[];
  /** A tracing project to record the reply's run into: its id or exact name. Unknown is 404 project_not_found and nothing starts. */
  readonly project?: string;
}

/** `POST /threads/{threadId}/chat/turns/{turnId}/edit`: the edited message, sent as a new branch. */
export interface StudioChatEditRequest {
  readonly message: string;
  readonly model?: string;
  /** The run's reasoning effort, as on a run request (thread.ts): sent as its `modelSettings.reasoningEffort`. */
  readonly reasoningEffort?: StudioReasoningEffort;
  /** As on a new message. */
  readonly preset?: StudioPresetRef | null;
}

/**
 * `POST /threads/{threadId}/chat/replies/{runId}/retry`: the same message in the same turn again, given the conversation
 * to the reply that turn follows as the thread's runs hold it; optionally under another preset.
 */
export interface StudioChatRetryRequest {
  readonly preset?: StudioPresetRef | null;
  readonly model?: string;
  /** The run's reasoning effort, as on a run request (thread.ts): sent as its `modelSettings.reasoningEffort`. */
  readonly reasoningEffort?: StudioReasoningEffort;
}

/** A tool call the agent made in a reply. `arguments` is null when the provider did not stream it. */
export interface StudioChatToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: JsonObject | null;
  /**
   * Null before the call finishes; otherwise reflects tool execution. For `ask_agent` and `ask_agent_result`,
   * `refused`, `not_sent`, and `failed` also set `ok` to false. `done`, `timed_out`, and `running` keep `ok` true
   * if execution succeeded. Read the ask's reason code from `ask.code` when the outcome is included, or from
   * `result.code` when the result is available. The `error` field is for tool execution errors.
   */
  readonly ok: boolean | null;
  /**
   * The tool's result, as the call returned it. On an ask_agent call whose open ask a later ask_agent_result call of the
   * run collected, a result with its own `open` true reads `open` false with `collectedBy` (the same object as
   * `ask.collectedBy`, see `collectedResult`); its `status`, `code` and `message` stay as the model was told. The
   * model's history of the turn comes from the reply's text, not from these calls.
   */
  readonly result: JsonValue | null;
  readonly error: string | null;
  /**
   * An ask_agent or ask_agent_result call with a result: how the ask went. An open ask a later call collected has
   * `open` false and `collectedBy` naming that call (`collectedAsk`). For a sending call whose result omitted the
   * run ID, Chat fills `runId` from the retained run linked to that sending call, if recorded.
   */
  readonly ask?: StudioAskOutcome;
  /** The ask handle recorded when the sending call returned open, even if the result body was omitted. */
  readonly askId?: string;
  /** The configured wait and ask allowance recorded at the start of this ask_agent call, not its elapsed runtime. */
  readonly askWait?: StudioAskWait;
}

export interface StudioChatUserMessage {
  readonly role: "user";
  readonly turn: string;
  readonly text: string;
}

export interface StudioChatAgentMessage {
  readonly role: "agent";
  readonly turn: string;
  /** The run that is this attempt at the reply. */
  readonly runId: string;
  readonly status: StudioRunStatus;
  /** The answer; while running (or after a stop) the text streamed so far. */
  readonly text: string;
  readonly error: string | null;
  readonly toolCalls: readonly StudioChatToolCall[];
  /** The run preset this reply ran with (presets.ts); absent for the agent as written. */
  readonly preset?: StudioRunPreset;
  /** The model's output limit cut this reply (R605): the provider's own stop, as the run stored it; absent otherwise. */
  readonly outputTruncation?: StudioChatOutputTruncation;
}

/** A provider-native output-limit stop: never inferred from the text, its length or its usage. */
export type StudioChatOutputTruncation = {
  readonly reason: "output_limit";
  readonly providerStopReason: string;
} | {
  /** The run's byte limit (`outputTruncation`) dropped the bytes past it; the sizes are in UTF-8 bytes. */
  readonly reason: "byte_limit";
  readonly limitBytes: number;
  readonly keptBytes: number;
  readonly originalBytes: number;
  /** Present when the provider also stopped at its own cap. */
  readonly providerStopReason?: string;
};

const ownOf = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined);
const countOf = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The output-truncation marker a stored agent output carries, read as own fields and only when it has the exact
 * shape of one variant (else undefined): `output_limit` with a provider stop, or `byte_limit` with its three sizes.
 */
export function studioOutputTruncationOf(value: unknown): StudioChatOutputTruncation | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const reason = ownOf(value, "reason");
  const stop = ownOf(value, "providerStopReason");
  if (reason === "output_limit") return typeof stop === "string" && stop !== "" ? { reason, providerStopReason: stop } : undefined;
  if (reason !== "byte_limit") return undefined;
  const limitBytes = ownOf(value, "limitBytes");
  const keptBytes = ownOf(value, "keptBytes");
  const originalBytes = ownOf(value, "originalBytes");
  if (!countOf(limitBytes) || !countOf(keptBytes) || !countOf(originalBytes) || limitBytes < 1) return undefined;
  if (stop !== undefined && (typeof stop !== "string" || stop === "")) return undefined;
  return { reason, limitBytes, keptBytes, originalBytes, ...(stop === undefined ? {} : { providerStopReason: stop }) };
}

/** The marker of a run's last agent step (the answer the run delivered), or undefined. */
export function studioRunOutputTruncation(steps: readonly { readonly kind?: unknown; readonly output?: unknown }[]): StudioChatOutputTruncation | undefined {
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index]!;
    if (step.kind !== "agent") continue;
    const output = Object.hasOwn(step, "output") ? step.output : undefined;
    if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
    return studioOutputTruncationOf(ownOf(output, "outputTruncation"));
  }
  return undefined;
}

export type StudioChatMessage = StudioChatUserMessage | StudioChatAgentMessage;

/** Another branch or attempt to switch to: its turn or run, and the newest reply under it (open it as `leaf`). */
export interface StudioChatChoice {
  readonly id: string;
  readonly leaf: string;
}

/** What surrounds one transcript message: its siblings (a user message) or attempts (a reply), in order. */
export interface StudioChatNavigation {
  readonly choices: readonly StudioChatChoice[];
  /** This message's place in `choices`. */
  readonly index: number;
}

export interface StudioChatView {
  readonly protocol: typeof STUDIO_CHAT_PROTOCOL;
  readonly threadId: string;
  /** The thread's entry; null until the thread is bound to one. */
  readonly entryId: string | null;
  /** The reply the transcript ends at; null for a thread with no turn yet. */
  readonly leaf: string | null;
  readonly transcript: readonly StudioChatMessage[];
  /** `sha256:` over the transcript's canonical JSON. */
  readonly transcriptHash: string;
  /** One entry per transcript message, in the same order. */
  readonly navigation: readonly StudioChatNavigation[];
  /** The thread's run that executes now or waits to start (`queued`), on this branch or another, or null. */
  readonly activeRunId: string | null;
}

/**
 * What a reply's `workflow.model.stream` events give the chat while it is written: the text the model streamed,
 * or the tool call it made with its arguments. The text is the local content lane's (`modelStream.text`, kept
 * on this machine, redacted across pieces, none with `--content-lane=off`), from a delta or from the
 * `completed` event that releases what the redaction held back; the tool call is the chat adapter's copy
 * (`metadata.chat.toolCall`, whole). Core's event keeps only their lengths and argument keys; neither copy
 * goes into a trace.
 */
export type StudioChatStreamPiece =
  | { readonly delta: string }
  | { readonly toolCall: { readonly id: string; readonly name: string; readonly arguments: JsonObject } };

/** Model-stream kinds whose `text` is part of the answer (a `completed` releases held text). */
const TEXT_KINDS: ReadonlySet<unknown> = new Set(["model.stream.delta", "model.stream.completed"]);

/** The chat piece a stored or streamed run event carries, or undefined. */
export function studioChatStreamPieceOf(event: unknown): StudioChatStreamPiece | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const record = event as { kind?: unknown; path?: unknown; modelStream?: unknown; metadata?: { chat?: unknown } };
  if (record.kind !== "workflow.model.stream" || (Array.isArray(record.path) && record.path.length > 0)) return undefined; // a forwarded token (tool child, team member) names `path`: the reply is the top level only
  const stream = record.modelStream as { kind?: unknown; text?: unknown } | null | undefined;
  if (typeof stream === "object" && stream !== null && TEXT_KINDS.has(stream.kind) && typeof stream.text === "string" && stream.text !== "") {
    return { delta: stream.text };
  }
  const chat = record.metadata?.chat as Record<string, unknown> | null | undefined;
  const call = typeof chat === "object" && chat !== null ? chat.toolCall as Record<string, unknown> | undefined : undefined;
  if (typeof call !== "object" || call === null || typeof call.id !== "string" || typeof call.name !== "string") return undefined;
  const args = typeof call.arguments === "object" && call.arguments !== null && !Array.isArray(call.arguments) ? call.arguments as JsonObject : {};
  return { toolCall: { id: call.id, name: call.name, arguments: args } };
}

const invalid = (message: string, details?: Record<string, unknown>) => new StudioProtocolError("invalid_request", message, 400, details);

function body(value: unknown, what: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${what} must be a JSON object`);
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw invalid(`${what} does not take ${extra.map((key) => JSON.stringify(key)).join(", ")}`, { fields: extra });
  return value as Record<string, unknown>;
}

function message(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw invalid("message must be a non-empty string", { field: "message" });
  if (value.length > STUDIO_CHAT_MESSAGE_LIMIT) {
    throw invalid(`message is longer than ${STUDIO_CHAT_MESSAGE_LIMIT} characters`, { field: "message", limit: STUDIO_CHAT_MESSAGE_LIMIT });
  }
  return value;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function images(value: unknown): readonly StudioChatImage[] {
  const field = { field: "images" };
  if (!Array.isArray(value) || value.length < 1) throw invalid("images must be a non-empty array", field);
  if (value.length > STUDIO_CHAT_IMAGES_MAX) throw invalid(`images can hold at most ${STUDIO_CHAT_IMAGES_MAX} images`, field);
  let bytes = 0;
  const parsed = value.map((item): StudioChatImage => {
    const image = body(item, "image", ["mediaType", "data"]);
    const mediaType = image.mediaType;
    if (typeof mediaType !== "string" || !(STUDIO_CHAT_IMAGE_TYPES as readonly string[]).includes(mediaType)) {
      throw invalid("an image's mediaType must be image/png, image/jpeg, image/gif or image/webp", field);
    }
    const data = image.data;
    if (typeof data !== "string" || data.length % 4 !== 0 || !BASE64.test(data)) throw invalid("an image's data must be base64", field);
    bytes += (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
    return { mediaType: mediaType as StudioChatImageType, data };
  });
  if (bytes > STUDIO_CHAT_IMAGES_LIMIT_BYTES) {
    throw invalid(`the images in one message must be at most ${STUDIO_CHAT_IMAGES_LIMIT_BYTES} bytes in total`, field);
  }
  return parsed;
}

export function parseStudioChatSendRequest(value: unknown): StudioChatSendRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  const request = body(value, "chat message", ["message", "after", "preset", "model", "reasoningEffort", "images", "project"]);
  const text = message(request.message);
  const after = request.after;
  if (after !== undefined && after !== null && (typeof after !== "string" || after === "")) {
    throw invalid("after must be a reply's run id or null", { field: "after" });
  }
  const sent = Object.hasOwn(request, "images") ? images(request.images) : undefined;
  const project = Object.hasOwn(request, "project") ? parseStudioRunProjectRef(request.project) : undefined;
  return withPreset({
    message: text, ...(after === undefined ? {} : { after: after as string | null }), ...(sent === undefined ? {} : { images: sent }),
    ...(project === undefined ? {} : { project })
  }, request.preset, request.model, request.reasoningEffort);
}

export function parseStudioChatEditRequest(value: unknown): StudioChatEditRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  const request = body(value, "chat edit", ["message", "preset", "model", "reasoningEffort"]);
  return withPreset({ message: message(request.message) }, request.preset, request.model, request.reasoningEffort);
}

/** A retry reruns its turn's message, in that turn, after the same reply; it may name a preset. */
export function parseStudioChatRetryRequest(value: unknown): StudioChatRetryRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  const request = body(value, "chat retry", ["preset", "model", "reasoningEffort"]);
  return withPreset({}, request.preset, request.model, request.reasoningEffort);
}

function withPreset<T extends object>(request: T, value: unknown, modelValue: unknown, effortValue: unknown): T & {
  readonly preset?: StudioPresetRef | null; readonly model?: string; readonly reasoningEffort?: StudioReasoningEffort;
} {
  const preset = parseStudioPresetRef(value);
  const model = parseStudioRunModel(modelValue);
  const reasoningEffort = parseStudioReasoningEffort(effortValue);
  return {
    ...request, ...(preset === undefined ? {} : { preset }), ...(model === undefined ? {} : { model }), ...(reasoningEffort === undefined ? {} : { reasoningEffort })
  };
}

function isHistoryMessage(value: unknown): value is StudioChatHistoryMessage {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return (item.role === "user" || item.role === "assistant") && typeof item.content === "string";
}

/**
 * The message a run started outside Chat (in Graph, or through the API) shows as a chat turn: its input is one user
 * message, as text or as an object holding only `message`. Anything else (no text, more fields, Chat's own turn shape,
 * other graph state) is not a message Chat can show, and the run stays out of the chat.
 */
export function studioChatGraphMessageOf(value: unknown): string | undefined {
  const text = typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 1 ? (value as Record<string, unknown>).message : value;
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/** The chat turn a run input holds, or undefined when the run was not started as a chat turn. */
export function studioChatTurnOf(value: unknown): StudioChatTurnInput | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const chat = input.chat as Record<string, unknown> | undefined;
  if (typeof input.message !== "string" || !Array.isArray(input.history) || typeof chat !== "object" || chat === null) return undefined;
  if (typeof chat.turn !== "string" || chat.turn === "" || (chat.after !== null && typeof chat.after !== "string")) return undefined;
  if (!input.history.every(isHistoryMessage)) return undefined;
  const history = input.history.map((item) => ({ role: item.role, content: item.content }));
  return { message: input.message, history, chat: { turn: chat.turn, after: chat.after as string | null } };
}
