// A LangGraph run's `messages` as a conversation (LangGraph Studio's chat mode, read-only): one concern, pure. A
// LangGraph bridge run's output is the graph's final state (the bridge sends `values` as the run's output), so a
// MessagesState graph's run holds LangChain's serialized messages: each a BaseMessage's JSON dump
// ({type: "human" | "ai" | "tool" | "system" | "AIMessageChunk", content, id?, tool_calls?, tool_call_id?, status?}), or
// the older `lc` constructor form ({lc: 1, type: "constructor", id: [..., "HumanMessage"], kwargs}), or the role-style
// dicts LangChain also accepts as input ({role: "user" | "assistant" | "system" | "tool", content}). Content is text or
// a list of content blocks: text blocks are joined, an inline base64 image (png, jpeg, gif or webp) is shown as an image
// beside the text, any other image block is a short placeholder (a remote source is never read, put in the output or
// fetched; the page's CSP blocks it anyway), any other block is left out. A tool message is shown under the call it answers (by `tool_call_id`); a call
// with no answer yet (a thread interrupted before its tools ran) is pending, never failed. Every field read is the
// value's own (Object.hasOwn), and a shape this does not know is skipped, never thrown on.

import type { StudioChatToolCall, StudioRunView } from "@omega/studio-protocol/client";

/** An inline image of a message: its type and a `data:` URL, never a remote source. */
export interface LangChainImage { readonly mediaType: string; readonly src: string }

export type LangChainChatItem =
  | { readonly kind: "user"; readonly key: string; readonly text: string; readonly images?: readonly LangChainImage[] }
  | { readonly kind: "agent"; readonly key: string; readonly text: string; readonly toolCalls: readonly StudioChatToolCall[]; readonly images?: readonly LangChainImage[] }
  | { readonly kind: "system"; readonly key: string; readonly text: string; readonly images?: readonly LangChainImage[] }
  /** A tool's answer to a call the transcript does not hold (trimmed history): shown on its own. */
  | { readonly kind: "tool"; readonly key: string; readonly name: string; readonly text: string; readonly ok: boolean; readonly images?: readonly LangChainImage[] };

/** What an image content block shows instead of its source. */
export const IMAGE_PLACEHOLDER = "[image]";

type Role = "user" | "agent" | "system" | "tool";

const TYPE_ROLE: Readonly<Record<string, Role>> = {
  human: "user", HumanMessage: "user", HumanMessageChunk: "user", user: "user",
  ai: "agent", AIMessage: "agent", AIMessageChunk: "agent", assistant: "agent",
  system: "system", SystemMessage: "system", SystemMessageChunk: "system",
  tool: "tool", ToolMessage: "tool", ToolMessageChunk: "tool"
};

type Fields = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: Fields, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function ownString(value: Fields, key: string): string | undefined {
  const field = own(value, key);
  return typeof field === "string" ? field : undefined;
}

/** The message's role and its fields (an `lc` constructor's are its kwargs), or undefined for a shape this does not know. */
function messageOf(value: unknown): { readonly role: Role; readonly fields: Fields } | undefined {
  if (!isObject(value)) return undefined;
  if (own(value, "lc") === 1 && own(value, "type") === "constructor") {
    const path = own(value, "id");
    const kwargs = own(value, "kwargs");
    const name = Array.isArray(path) ? path.at(-1) : undefined;
    const role = typeof name === "string" && Object.hasOwn(TYPE_ROLE, name) ? TYPE_ROLE[name] : undefined;
    return role === undefined || !isObject(kwargs) ? undefined : { role, fields: kwargs };
  }
  const type = ownString(value, "type") ?? ownString(value, "role");
  const role = type !== undefined && Object.hasOwn(TYPE_ROLE, type) ? TYPE_ROLE[type] : undefined;
  return role === undefined ? undefined : { role, fields: value };
}

/** Whether the message is a person's whose content is plain text (one an edit can send again without losing a block). */
export function plainUserMessage(value: unknown): boolean {
  const message = messageOf(value);
  return message?.role === "user" && typeof own(message.fields, "content") === "string";
}

const DATA_URL = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_TYPE = /^image\/(?:png|jpeg|gif|webp)$/;

function dataImage(url: unknown): LangChainImage | undefined {
  const match = typeof url === "string" ? DATA_URL.exec(url) : null;
  return match === null ? undefined : { mediaType: match[1]!, src: url as string };
}

function base64Image(mediaType: unknown, data: unknown): LangChainImage | undefined {
  if (typeof mediaType !== "string" || !IMAGE_TYPE.test(mediaType) || typeof data !== "string" || !BASE64.test(data)) return undefined;
  return { mediaType, src: `data:${mediaType};base64,${data}` };
}

/** The inline base64 image of a content block (in any shape LangChain or a provider writes), or undefined: remote sources are never read. */
export function imageOf(block: unknown): LangChainImage | undefined {
  if (!isObject(block)) return undefined;
  const type = ownString(block, "type");
  if (type === "image_url") {
    const url = own(block, "image_url");
    return dataImage(isObject(url) ? own(url, "url") : url);
  }
  if (type !== "image") return undefined;
  const url = own(block, "url");
  if (url !== undefined) return dataImage(url);
  const source = own(block, "source");
  if (isObject(source)) return ownString(source, "type") === "base64" ? base64Image(own(source, "media_type"), own(source, "data")) : undefined;
  const sourceType = ownString(block, "source_type");
  if (sourceType !== undefined && sourceType !== "base64") return undefined;
  return base64Image(own(block, "mime_type"), own(block, sourceType === undefined ? "base64" : "data"));
}

function isImageBlock(block: unknown): boolean {
  if (!isObject(block)) return false;
  const type = ownString(block, "type");
  return type === "image_url" || type === "image";
}

/** A message's content as text: a string, or its text blocks joined with each image block as a placeholder. */
export function contentText(content: unknown): string {
  return contentParts(content, false).text;
}

/** A message's content as its text and its inline images; with `show`, an image `imageOf` reads is left out of the text. */
function contentParts(content: unknown, show: boolean): { readonly text: string; readonly images: readonly LangChainImage[] } {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const images: LangChainImage[] = [];
  const text = content.map((block: unknown) => {
    if (typeof block === "string") return block;
    if (!isObject(block)) return "";
    if (ownString(block, "type") === "text") return ownString(block, "text") ?? "";
    if (!isImageBlock(block)) return "";
    const image = show ? imageOf(block) : undefined;
    if (image === undefined) return IMAGE_PLACEHOLDER;
    images.push(image);
    return "";
  }).join("");
  return { text, images };
}

function toolCallsOf(fields: Fields): StudioChatToolCall[] {
  const calls = own(fields, "tool_calls");
  if (!Array.isArray(calls)) return [];
  return calls.flatMap((call: unknown): StudioChatToolCall[] => {
    if (!isObject(call)) return [];
    const name = ownString(call, "name");
    const id = ownString(call, "id");
    if (name === undefined || id === undefined) return [];
    const args = own(call, "args");
    return [{ id, name, arguments: isObject(args) ? args as StudioChatToolCall["arguments"] : null, ok: null, result: null, error: null }];
  });
}

/** LangChain's serialized messages as the transcript shows them; anything but an array is no messages. */
export function langChainTranscript(messages: unknown): readonly LangChainChatItem[] {
  if (!Array.isArray(messages)) return [];
  const items: LangChainChatItem[] = [];
  /** Where each call waiting for its answer is: the agent item's index in `items`, and the call's in its list. */
  const calls = new Map<string, { readonly item: number; readonly call: number }>();
  messages.forEach((value: unknown, index) => {
    const message = messageOf(value);
    if (message === undefined) return;
    const { role, fields } = message;
    const id = ownString(fields, "id");
    const key = id === undefined ? String(index) : `${index}:${id}`;
    const { text, images } = contentParts(own(fields, "content"), true);
    const shown = images.length > 0 ? { images } : {};
    if (role === "user" || role === "system") { items.push({ kind: role, key, text, ...shown }); return; }
    if (role === "agent") {
      const toolCalls = toolCallsOf(fields);
      toolCalls.forEach((call, at) => calls.set(call.id, { item: items.length, call: at }));
      items.push({ kind: "agent", key, text, toolCalls, ...shown });
      return;
    }
    const callId = ownString(fields, "tool_call_id");
    if (callId === undefined) return;
    const ok = ownString(fields, "status") !== "error";
    const place = calls.get(callId);
    const agent = place === undefined ? undefined : items[place.item];
    if (place === undefined || agent?.kind !== "agent") {
      items.push({ kind: "tool", key, name: ownString(fields, "name") ?? "tool", text, ok, ...shown });
      return;
    }
    calls.delete(callId);
    // Folded into its call, the answer keeps its text as it is (placeholders included).
    const answer = contentText(own(fields, "content"));
    const toolCalls = agent.toolCalls.map((call, at) => at !== place.call ? call
      : { ...call, ok, result: ok ? answer : null, error: ok ? null : answer });
    items[place.item] = { ...agent, toolCalls };
  });
  return items;
}

/** The message's own `id` (the part of its key after its place), or undefined for a message that has none. */
export function messageIdOf(item: LangChainChatItem): string | undefined {
  const at = item.key.indexOf(":");
  return at < 0 ? undefined : item.key.slice(at + 1);
}

/** The `messages` array of a value, read as its own field; undefined when it has none. */
export function messagesIn(value: unknown): readonly unknown[] | undefined {
  if (!isObject(value)) return undefined;
  const messages = own(value, "messages");
  return Array.isArray(messages) ? messages : undefined;
}

/**
 * A bridge run's messages, from what its read already holds: its output (a LangGraph run's final values), else the newest
 * checkpoint's values (a state edit's). A run that waits or failed holds no values of the graph (its output is the wait
 * or the error, its checkpoints the turn's input), and a turn's input is never shown as the run's state: it has none.
 */
export function bridgeRunMessages(view: StudioRunView | undefined): readonly unknown[] | undefined {
  if (view === undefined) return undefined;
  const output = messagesIn(view.output);
  if (output !== undefined) return output;
  const checkpoints = [...view.checkpoints].reverse();
  for (const checkpoint of checkpoints) {
    const values = messagesIn(own(checkpoint.state, "values"));
    if (values !== undefined && values.length > 0) return values;
  }
  return undefined;
}

/** The messages a run was given for its turn, for a run that has none of its own yet: it works, waits or failed. */
export function askedMessages(view: StudioRunView | undefined): readonly unknown[] {
  for (const checkpoint of [...view?.checkpoints ?? []].reverse()) {
    const input = messagesIn(own(checkpoint.state, "input"));
    if (input !== undefined && input.length > 0) return input;
  }
  return [];
}

/** The error a failed run ended with, as it was recorded; undefined when it holds none. */
export function runError(view: StudioRunView | undefined): string | undefined {
  return view !== undefined && isObject(view.output) ? ownString(view.output, "error") : undefined;
}
