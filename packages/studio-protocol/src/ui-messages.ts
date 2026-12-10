// Generative UI messages: what a LangGraph graph's `push_ui_message(name, props, message=...)` (Python) or
// `typedUi(config).push(...)` (JS) emits into its `ui` state key and onto the `custom` stream, and what Studio's
// sandboxed component frame and its host page say to each other. Browser-safe: no Node imports.

import { isJsonObject as isJsonObjectUnbounded, type JsonObject } from "./json.js";

/** `type` of a UI message item. */
export const STUDIO_UI_MESSAGE_TYPE = "ui";
/** `type` of the item that removes an earlier UI message by id. */
export const STUDIO_UI_REMOVE_TYPE = "remove-ui";

/**
 * One UI message: a named component with props, attached to the chat message `metadata.message_id` names (if any).
 * Props pushed with push_ui_message are sent to the component frame as they are; do not put secrets in them.
 */
export interface StudioUiMessage {
  readonly type: typeof STUDIO_UI_MESSAGE_TYPE;
  readonly id: string;
  readonly name: string;
  readonly props: JsonObject;
  readonly metadata: JsonObject;
}
/** The remove form: drops the UI message with this id. */
export interface StudioUiRemove { readonly type: typeof STUDIO_UI_REMOVE_TYPE; readonly id: string }
/** A UI item: a message to show, or the remove form. */
export type StudioUiItem = StudioUiMessage | StudioUiRemove;

/** An item as LangGraph wrote it (`id`, `name`, `props`, optional `metadata`; or `{ type: "remove-ui", id }`), or undefined for anything else. */
export function parseStudioUiItem(value: unknown): StudioUiItem | undefined {
  if (!isRecord(value)) return undefined;
  const { type, id } = value;
  if (!isLabel(id, MAX_LABEL)) return undefined;
  if (type === STUDIO_UI_REMOVE_TYPE) return { type, id };
  if (type !== STUDIO_UI_MESSAGE_TYPE || !isLabel(value.name, MAX_LABEL)) return undefined;
  const metadata = value.metadata === undefined ? {} : value.metadata;
  if (!isJsonObject(value.props) || !isJsonObject(metadata)) return undefined;
  if (jsonLength(value.props) > MAX_PROPS_BYTES || jsonLength(metadata) > MAX_PROPS_BYTES) return undefined;
  return { type, id, name: value.name, props: value.props, metadata };
}
/**
 * LangGraph's `ui_message_reducer`: apply one item to the list. A message whose id is already listed replaces it (its
 * props are merged into the old ones when `metadata.merge` is true); a remove drops that id; order is first appearance.
 */
export function reduceStudioUiItems(items: readonly StudioUiMessage[], next: StudioUiItem): StudioUiMessage[] {
  if (next.type === STUDIO_UI_REMOVE_TYPE) return items.filter((item) => item.id !== next.id);
  const at = items.findIndex((item) => item.id === next.id);
  if (at < 0) return [...items, next];
  const merged: StudioUiMessage = next.metadata.merge === true ? { ...next, props: { ...items[at]!.props, ...next.props } } : next;
  return items.map((item, index) => index === at ? merged : item);
}
/** The messages that attach to the chat message with this id (`metadata.message_id`), in list order. */
export function studioUiMessagesFor(items: readonly StudioUiMessage[], messageId: string): StudioUiMessage[] {
  return items.filter((item) => item.metadata.message_id === messageId);
}

/** Host page -> frame, first on every frame document: a fresh random nonce (32 lowercase hex characters) for this load. */
export const STUDIO_UI_HELLO_MESSAGE = "omega-ui:hello";
/** Frame -> host: the reply to the hello, echoing its nonce. The host posts nothing else until it arrives from that frame. */
export const STUDIO_UI_READY_MESSAGE = "omega-ui:ready";
/** Host page -> frame: the component to render and its props. */
export const STUDIO_UI_PROPS_MESSAGE = "omega-ui:props";
/** Host page -> frame: the component bundle's code, for the frame to run inside itself. */
export const STUDIO_UI_LOAD_MESSAGE = "omega-ui:load";
/** Frame -> host: the content height the frame needs (whole pixels, 0..STUDIO_UI_MAX_FRAME_HEIGHT). */
export const STUDIO_UI_SIZE_MESSAGE = "omega-ui:size";
/** Frame -> host: something the component reports (a button press): a name and a JSON payload. Data, never code. */
export const STUDIO_UI_EVENT_MESSAGE = "omega-ui:event";
/** Frame -> host: the component failed to load or render (a short text). */
export const STUDIO_UI_ERROR_MESSAGE = "omega-ui:error";
/** The largest content height, in whole pixels, that a frame may report. */
export const STUDIO_UI_MAX_FRAME_HEIGHT = 4000;

const MAX_LABEL = 256;
const MAX_EVENT_NAME = 128;
const MAX_ERROR_LENGTH = 2000;
const MAX_PROPS_BYTES = 1024 * 1024;
const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isLabel = (value: unknown, max: number): value is string => typeof value === "string" && value !== "" && value.length <= max;
const isNonce = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
const jsonLength = (value: JsonObject): number => JSON.stringify(value).length;
/** A JSON object of bounded depth: a cyclic or absurdly deep value is not JSON for this purpose. */
const isJsonObject = (value: unknown): value is JsonObject => {
  try { return isJsonObjectUnbounded(value); } catch { return false; }
};

/** Every host -> frame message after the hello carries the load's nonce; the frame ignores one whose nonce differs. */
export type StudioUiHostMessage =
  | { readonly type: typeof STUDIO_UI_HELLO_MESSAGE; readonly nonce: string }
  | { readonly type: typeof STUDIO_UI_LOAD_MESSAGE; readonly code: string; readonly nonce: string }
  | { readonly type: typeof STUDIO_UI_PROPS_MESSAGE; readonly name: string; readonly props: JsonObject; readonly id: string; readonly nonce: string };
/** Every frame -> host message carries the load's nonce; the host drops one without it. */
export type StudioUiFrameMessage =
  | { readonly type: typeof STUDIO_UI_READY_MESSAGE; readonly nonce: string }
  | { readonly type: typeof STUDIO_UI_SIZE_MESSAGE; readonly height: number; readonly nonce: string }
  | { readonly type: typeof STUDIO_UI_EVENT_MESSAGE; readonly name: string; readonly payload: JsonObject; readonly nonce: string }
  | { readonly type: typeof STUDIO_UI_ERROR_MESSAGE; readonly message: string; readonly nonce: string };
/** A message from the frame, validated against the fixed schema (unknown types, extra keys, wrong shapes, oversize values: undefined). */
export function parseStudioUiFrameMessage(data: unknown): StudioUiFrameMessage | undefined {
  if (!isRecord(data)) return undefined;
  const keys = Object.keys(data).sort().join(",");
  const { nonce } = data;
  if (!isNonce(nonce)) return undefined;
  if (data.type === STUDIO_UI_READY_MESSAGE) return keys === "nonce,type" ? { type: data.type, nonce } : undefined;
  if (data.type === STUDIO_UI_SIZE_MESSAGE) {
    const { height } = data;
    if (keys !== "height,nonce,type" || typeof height !== "number" || !Number.isInteger(height) || height < 0 || height > STUDIO_UI_MAX_FRAME_HEIGHT) return undefined;
    return { type: data.type, height, nonce };
  }
  if (data.type === STUDIO_UI_EVENT_MESSAGE) {
    const { name, payload } = data;
    if (keys !== "name,nonce,payload,type" || !isLabel(name, MAX_EVENT_NAME) || !isJsonObject(payload) || jsonLength(payload) > MAX_EVENT_PAYLOAD_BYTES) return undefined;
    return { type: data.type, name, payload, nonce };
  }
  if (data.type === STUDIO_UI_ERROR_MESSAGE) {
    const { message } = data;
    if (keys !== "message,nonce,type" || typeof message !== "string" || message.length > MAX_ERROR_LENGTH) return undefined;
    return { type: data.type, message, nonce };
  }
  return undefined;
}

/** One component bundle of an entry (`GET /studio/v1/entries/{entryId}/ui`). `name` is the langgraph.json `ui` key. */
export interface StudioUiBundle {
  readonly name: string;
  /** The project file the `ui` entry names (relative to the project root). */
  readonly file: string;
  /** Content hash (hex) of the built JS and CSS. */
  readonly hash: string;
  readonly js: string;
  readonly css: string | null;
}
/** A `ui` entry that failed to build: names the component file. */
export interface StudioUiBuildError { readonly name: string; readonly file: string; readonly message: string }
/** The built UI of one entry: its component bundles and the `ui` entries that failed to build. */
export interface StudioEntryUi { readonly bundles: readonly StudioUiBundle[]; readonly errors: readonly StudioUiBuildError[] }
