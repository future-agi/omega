// A LangGraph graph that keeps a conversation (an input schema with `messages`): which entries are one, and the input
// that adds one message to it.

import type { JsonValue } from "@omega/core";
import type { StudioChatImage } from "@omega/studio-protocol";
import type { StudioProjectEntry } from "./types.js";

/**
 * A LangGraph bridge entry whose described input schema has a `messages` property (a MessagesState graph). Own
 * fields only: the schema is the bridge process's JSON, never trusted to have a clean prototype chain.
 */
export function isMessagesGraphEntry(entry: StudioProjectEntry): boolean {
  if (
    entry.kind !== "bridge" ||
    !Object.hasOwn(entry, "framework") ||
    entry.framework !== "langgraph"
  )
    return false;
  const schema = Object.hasOwn(entry, "inputSchema") ? entry.inputSchema : undefined;
  const properties =
    schema !== undefined && Object.hasOwn(schema, "properties") ? schema.properties : undefined;
  if (!isJsonObject(properties) || !Object.hasOwn(properties, "messages")) return false;
  const messages = properties.messages;
  return isJsonObject(messages) && (!Object.hasOwn(messages, "type") || messages.type === "array");
}

/** A graph turn's input: the message appended to `messages` as one human message, in LangChain's serialized form. */
export function graphMessageInput(message: string, images?: readonly StudioChatImage[]): JsonValue {
  if (images === undefined || images.length === 0)
    return { messages: [{ type: "human", content: message }] };
  const blocks = images.map((image) => ({
    type: "image_url",
    image_url: { url: `data:${image.mediaType};base64,${image.data}` },
  }));
  return { messages: [{ type: "human", content: [{ type: "text", text: message }, ...blocks] }] };
}

/**
 * A run input for this entry, where text or a channel message's content parts sent to a messages graph become its one new
 * message. Such a graph takes only its state object, so without this every message of a channel fails. Any other input or
 * entry is returned unchanged.
 */
export function messagesGraphRunInput<T>(
  entry: StudioProjectEntry | undefined,
  input: T,
): T | JsonValue {
  if (
    entry === undefined ||
    (typeof input !== "string" && !Array.isArray(input)) ||
    !isMessagesGraphEntry(entry)
  )
    return input;
  if (typeof input === "string") return graphMessageInput(input);
  const blocks = input.map(langChainBlock);
  return blocks.length === 0 || blocks.includes(undefined)
    ? input
    : { messages: [{ type: "human", content: blocks as JsonValue[] }] };
}

/** An Omega content part as the LangChain content block it stands for; undefined for anything else. */
function langChainBlock(part: unknown): JsonValue | undefined {
  if (!isJsonObject(part)) return undefined;
  const own = (name: string) =>
    Object.hasOwn(part, name) && typeof part[name] === "string"
      ? (part[name] as string)
      : undefined;
  const type = own("type"),
    text = own("text"),
    data = own("data"),
    url = own("url"),
    mimeType = own("mimeType"),
    filename = own("filename");
  if (type === "text") return text === undefined ? undefined : { type, text };
  if (type === "image") {
    const source =
      url ?? (data === undefined ? undefined : `data:${mimeType ?? "image/png"};base64,${data}`);
    return source === undefined ? undefined : { type: "image_url", image_url: { url: source } };
  }
  if (
    (type !== "file" && type !== "audio" && type !== "video") ||
    (data === undefined && url === undefined)
  )
    return undefined;
  return {
    type,
    ...(data === undefined ? { url: url! } : { base64: data }),
    ...(mimeType === undefined ? {} : { mime_type: mimeType }),
    ...(filename === undefined ? {} : { filename }),
  };
}

function isJsonObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
