// UI messages grouped by the chat message they attach to: the thread state's `ui` key, then the run's streamed UI
// frames (stream mode `ui`, or `custom` data in the UI item shape) applied in order with LangGraph's reducer.
import type { StudioModeFrame } from "@omega/studio-protocol/client";
import { parseStudioUiItem, reduceStudioUiItems, type StudioUiMessage } from "./protocol.js";

export interface UiMessageSource {
  /** The thread state's `ui` key (an array of items), read first. */
  readonly ui?: unknown;
  /** Stream frames in order; `ui` and `custom` frames whose data parses as a UI item are applied after `ui`. */
  readonly frames?: readonly StudioModeFrame[];
}
export interface GroupedUiMessages {
  /** message id (metadata.message_id) -> its UI messages, in reduced order. */
  readonly byMessage: ReadonlyMap<string, readonly StudioUiMessage[]>;
  /** Messages with no message_id: shown after the conversation. */
  readonly loose: readonly StudioUiMessage[];
}

/** The modes whose frames can carry a UI item. */
const UI_FRAME_MODES: ReadonlySet<string> = new Set(["ui", "custom"]);

/** The UI messages after the state's list and every frame, in reduced order. */
export function reducedUiMessages(source: UiMessageSource): StudioUiMessage[] {
  let items: StudioUiMessage[] = [];
  const apply = (value: unknown) => {
    const item = parseStudioUiItem(value);
    if (item !== undefined) items = reduceStudioUiItems(items, item);
  };
  if (Array.isArray(source.ui)) for (const value of source.ui as readonly unknown[]) apply(value);
  for (const frame of source.frames ?? []) if (UI_FRAME_MODES.has(frame.mode)) apply(frame.data);
  return items;
}

export function uiMessagesByChatMessage(source: UiMessageSource): GroupedUiMessages {
  const byMessage = new Map<string, StudioUiMessage[]>();
  const loose: StudioUiMessage[] = [];
  for (const item of reducedUiMessages(source)) {
    const messageId = item.metadata.message_id;
    if (typeof messageId !== "string" || messageId === "") { loose.push(item); continue; }
    const list = byMessage.get(messageId);
    if (list === undefined) byMessage.set(messageId, [item]);
    else list.push(item);
  }
  return { byMessage, loose };
}
