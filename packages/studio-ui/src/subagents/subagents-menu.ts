// Subagents' registrations (app/registry.ts): its drawer and its ⋯ menu item, there once a run is selected; the item
// names the running count when some run ("Subagents · 1 running", subagentsMenuLabel). Chat's own
// conversation panel (every turn's subagents, latest first) comes from the same chunk.

import { createElement } from "react";
import { DrawerChunkShell } from "../app/chunk-frame.js";
import { importChunk, lazyChunk, type ChunkShellState } from "../app/lazy-chunk.js";
import type { DrawerProps, DrawerRegistration, MenuItemRegistration } from "../app/registry.js";
import type { ConversationSubagentsProps } from "./SubagentsView.js";
import { SUBAGENTS_SHORTCUT } from "./subagent-keys.js";

const label = "Subagents";
const chunk = (retry: boolean) => importChunk(retry, "subagentsview", () => import("./SubagentsView.js"));
const shell = { label, whenShown: true as const, Shell: ({ close, failed, retry }: { readonly close: () => void } & ChunkShellState) =>
  createElement(DrawerChunkShell, { title: label, close, failed, retry }) };

/** The id Chat's workspace names while the conversation's panel is open (`data-drawer`). */
export const CONVERSATION_SUBAGENTS_DRAWER = "conversation-subagents";

/** A conversation's subagents, every turn, latest first (SubagentsView.tsx ConversationSubagentsDrawer). */
export const ConversationSubagentsDrawer = lazyChunk<ConversationSubagentsProps>((retry) => chunk(retry).then((module) => module.ConversationSubagentsDrawer), shell);

const Drawer = lazyChunk<DrawerProps>((retry) => chunk(retry).then((module) => module.SubagentsDrawer), shell);
export const subagentsDrawer: DrawerRegistration = { id: "subagents", label, Drawer };

/** The ⋯ menu item's words: "Subagents · 1 running" while some run, else "Subagents". */
export function subagentsMenuLabel(running: number): string {
  return running > 0 ? `Subagents · ${running} running` : "Subagents";
}

export const subagentsMenuItem: MenuItemRegistration = {
  id: "subagents", label: "Subagents", key: SUBAGENTS_SHORTCUT, viewOnly: true, available: (run) => run !== undefined, select: (context) => context.openDrawer("subagents")
};
