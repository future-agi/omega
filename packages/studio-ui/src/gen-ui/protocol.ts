// The generative-UI protocol as the page and the frame runtime use it: self-contained (no runtime import), because the
// protocol package's root pulls in Node modules and its `./client` entry does not export ui-messages, and because the
// server bundles frame-runtime.ts (and so this file) into every entry bundle. Each value is typed against its
// declaration in @omega/studio-protocol (ui-messages.ts), and protocol.test.ts checks the parsers agree with it.

import type * as Protocol from "@omega/studio-protocol";
import type { JsonObject, StudioUiFrameMessage, StudioUiHostMessage, StudioUiItem, StudioUiMessage } from "@omega/studio-protocol";
import { isRecord } from "../util/shared-guards.js";

export type {
  JsonObject, StudioEntryUi, StudioUiBuildError, StudioUiBundle, StudioUiFrameMessage, StudioUiHostMessage, StudioUiItem,
  StudioUiMessage, StudioUiRemove
} from "@omega/studio-protocol";

export const STUDIO_UI_MESSAGE_TYPE: typeof Protocol.STUDIO_UI_MESSAGE_TYPE = "ui";
export const STUDIO_UI_REMOVE_TYPE: typeof Protocol.STUDIO_UI_REMOVE_TYPE = "remove-ui";
export const STUDIO_UI_HELLO_MESSAGE: typeof Protocol.STUDIO_UI_HELLO_MESSAGE = "omega-ui:hello";
export const STUDIO_UI_READY_MESSAGE: typeof Protocol.STUDIO_UI_READY_MESSAGE = "omega-ui:ready";
export const STUDIO_UI_PROPS_MESSAGE: typeof Protocol.STUDIO_UI_PROPS_MESSAGE = "omega-ui:props";
export const STUDIO_UI_LOAD_MESSAGE: typeof Protocol.STUDIO_UI_LOAD_MESSAGE = "omega-ui:load";
export const STUDIO_UI_SIZE_MESSAGE: typeof Protocol.STUDIO_UI_SIZE_MESSAGE = "omega-ui:size";
export const STUDIO_UI_EVENT_MESSAGE: typeof Protocol.STUDIO_UI_EVENT_MESSAGE = "omega-ui:event";
export const STUDIO_UI_ERROR_MESSAGE: typeof Protocol.STUDIO_UI_ERROR_MESSAGE = "omega-ui:error";
export const STUDIO_UI_MAX_FRAME_HEIGHT: typeof Protocol.STUDIO_UI_MAX_FRAME_HEIGHT = 4000;

const MAX_LABEL = 256;
const MAX_EVENT_NAME = 128;
/** Longest error text the host accepts from the frame. */
export const STUDIO_UI_MAX_ERROR_LENGTH = 2000;
const MAX_PROPS_BYTES = 1024 * 1024;
const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024;
/** Deeper than this is not JSON for this purpose (a cyclic value never ends). */
const MAX_DEPTH = 200;

const isLabel = (value: unknown, max: number): value is string => typeof value === "string" && value !== "" && value.length <= max;
/** A load's nonce: 32 lowercase hex characters (128 bits). */
export const isStudioUiNonce = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/u.test(value);
const jsonLength = (value: JsonObject): number => JSON.stringify(value).length;

function isJsonValue(value: unknown, depth: number): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (depth > MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.every((item) => isJsonValue(item, depth + 1));
  return isPlainJsonObject(value, depth);
}
function isPlainJsonObject(value: unknown, depth: number): boolean {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return (proto === Object.prototype || proto === null) && Object.values(value).every((item) => isJsonValue(item, depth + 1));
}
/** A plain JSON object of bounded depth. */
export const isJsonObject = (value: unknown): value is JsonObject => isPlainJsonObject(value, 0);

/** See @omega/studio-protocol parseStudioUiItem. */
export const parseStudioUiItem: typeof Protocol.parseStudioUiItem = (value: unknown): StudioUiItem | undefined => {
  if (!isRecord(value)) return undefined;
  const { type, id } = value;
  if (!isLabel(id, MAX_LABEL)) return undefined;
  if (type === STUDIO_UI_REMOVE_TYPE) return { type, id };
  if (type !== STUDIO_UI_MESSAGE_TYPE || !isLabel(value.name, MAX_LABEL)) return undefined;
  const metadata = value.metadata === undefined ? {} : value.metadata;
  if (!isJsonObject(value.props) || !isJsonObject(metadata)) return undefined;
  if (jsonLength(value.props) > MAX_PROPS_BYTES || jsonLength(metadata) > MAX_PROPS_BYTES) return undefined;
  return { type, id, name: value.name, props: value.props, metadata };
};

/** See @omega/studio-protocol reduceStudioUiItems (LangGraph's `ui_message_reducer`). */
export const reduceStudioUiItems: typeof Protocol.reduceStudioUiItems = (items, next): StudioUiMessage[] => {
  if (next.type === STUDIO_UI_REMOVE_TYPE) return items.filter((item) => item.id !== next.id);
  const at = items.findIndex((item) => item.id === next.id);
  if (at < 0) return [...items, next];
  const merged: StudioUiMessage = next.metadata.merge === true ? { ...next, props: { ...items[at]!.props, ...next.props } } : next;
  return items.map((item, index) => index === at ? merged : item);
};

/** See @omega/studio-protocol parseStudioUiFrameMessage: the only frame -> host messages the page acts on. */
export const parseStudioUiFrameMessage: typeof Protocol.parseStudioUiFrameMessage = (data: unknown): StudioUiFrameMessage | undefined => {
  if (!isRecord(data)) return undefined;
  const keys = Object.keys(data).sort().join(",");
  const { nonce } = data;
  if (!isStudioUiNonce(nonce)) return undefined;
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
    if (keys !== "message,nonce,type" || typeof message !== "string" || message.length > STUDIO_UI_MAX_ERROR_LENGTH) return undefined;
    return { type: data.type, message, nonce };
  }
  return undefined;
};

/** The host's props message as the frame accepts it (exactly `type`, `name`, `props`, `id`, `nonce`), or undefined. */
export function parseStudioUiPropsMessage(data: unknown): Extract<StudioUiHostMessage, { type: typeof STUDIO_UI_PROPS_MESSAGE }> | undefined {
  if (!isRecord(data) || data.type !== STUDIO_UI_PROPS_MESSAGE) return undefined;
  if (Object.keys(data).sort().join(",") !== "id,name,nonce,props,type") return undefined;
  const { name, props, id, nonce } = data;
  if (!isLabel(name, MAX_LABEL) || !isLabel(id, MAX_LABEL) || !isJsonObject(props) || !isStudioUiNonce(nonce)) return undefined;
  return { type: data.type, name, props, id, nonce };
}
