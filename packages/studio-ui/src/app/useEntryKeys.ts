// The entry view's keyboard paths (UX spec §7): Mod+Enter runs or continues, Mod+. cancels, [ ] Home End move
// along the steps, j k open the next and the previous node, Enter opens the one with the focus on the map, f fits the graph, Esc closes the panel, ?
// shows the list, Alt+S opens the shown turn's subagents. Shortcuts stay off while typing, except Esc, Mod+Enter and Alt+S.

import { useEffect, useRef } from "react";
import { isSubagentsShortcut, SUBAGENTS_SHORTCUT } from "../subagents/subagent-keys.js";
import { visibleModal } from "./read-lifetime.js";

export { isSubagentsShortcut, SUBAGENTS_SHORTCUT };

export interface EntryKeyActions {
  readonly primary: () => void;
  readonly cancel: () => void;
  readonly step: (move: "previous" | "next" | "first" | "last") => void;
  readonly node: (move: "next" | "previous") => void;
  /** Enter or Space on a node of the map that has the focus: what a click on it does. */
  readonly openNode: (nodeId: string) => void;
  readonly fit: () => void;
  readonly escape: () => void;
  readonly help: () => void;
  /** `m`: the story or the map (below 1280 px), or the map's focus; absent where a screen has one view. */
  readonly view?: () => void;
  /** Alt+S: the Subagents panel of the turn shown; absent where a screen has none. */
  readonly subagents?: () => void;
}

/** The views of an agent that Help tells apart: its Graph, its Chat, the messages of a LangGraph run, and the screen of a task tree or a society. */
export type Workspace = "graph" | "chat" | "messages" | "tree";

/** The keys of Graph. Chat and the screen of a task tree or a society have some of them (ALSO_IN). */
export const ENTRY_SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ["Mod+Enter", "Run, or Continue a paused or interrupted run"],
  ["Mod+.", "Cancel a running turn, or stop a paused one"],
  ["[ and ]", "Previous and next step"],
  ["Home and End", "First and latest step"],
  ["Alt+← and Alt+→", "Previous and next version of a turn"],
  ["w", "Why the last answer came out as it did"],
  ["d", "Answers only, every step, or raw events; in State and Diff, the other tab"],
  ["/", "Write a message"],
  ["g", "Chat or Graph, for an agent"],
  ["m", "Story or map (narrower windows); the focus on the map, when both show"],
  ["Shift+T", "Timing, or back to the map"],
  ["f", "Fit the graph to the screen"],
  ["+, - and 0", "Zoom in, zoom out and fit, while the map has the focus"],
  ["j and k", "Open the next and previous node"],
  ["Enter", "Open the node that has the focus on the map"],
  ["p", "Try this call, in a step that called a model"],
  ["b and Shift+B", "Pause before or after the node that is open"],
  ["a and r", "On a decision with the focus: approve, or give a reason to reject"],
  ["\\", "Show or hide the chats"],
  [SUBAGENTS_SHORTCUT, "Subagents of the turn shown"],
  ["Esc", "Close the panel"],
  ["?", "Show these shortcuts"]
];

const ALSO_IN: Readonly<Record<Exclude<Workspace, "graph">, readonly string[]>> = {
  chat: ["Mod+.", "g", "a and r", "\\", SUBAGENTS_SHORTCUT, "Esc", "?"],
  messages: ["Mod+.", "g", "?"],
  tree: ["Mod+Enter", "Mod+.", "[ and ]", "Home and End", "j and k", "\\", "Esc", "?"]
};
/** The keys that do something in this view. */
export const shortcutsIn = (workspace: Workspace) => workspace === "graph" ? ENTRY_SHORTCUTS : ENTRY_SHORTCUTS.filter(([keys]) => ALSO_IN[workspace].includes(keys));

function focusedMapNode(target: EventTarget | null): string | undefined {
  const element = target as { matches?: (selector: string) => boolean; getAttribute?: (name: string) => string | null } | null;
  return element?.matches?.(".react-flow__node") === true ? element.getAttribute?.("data-id") ?? undefined : undefined;
}

export function useEntryKeys(actions: EntryKeyActions): void {
  const current = useRef(actions);
  current.current = actions;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Focus can be in the reconnect banner, outside the retained workspace.
      if (event.defaultPrevented || globalThis.document?.querySelector?.(".view:is([hidden],[inert])")) return;
      const act = current.current;
      // Dialog handlers get Escape first; the shortcuts sheet uses this fallback.
      if (event.key === "Escape") { act.escape(); return; }
      if (typeof document !== "undefined" && (document.activeElement?.closest('[aria-modal="true"]') || visibleModal())) return;
      const mod = event.metaKey || event.ctrlKey;
      const target = event.target as { closest?: (selector: string) => unknown } | null;
      const typing = target !== null && typeof target.closest === "function" && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null;
      // Held down it does so once: Continue would pass the next stop too, and a sent answer would start a run (input/held-key.ts).
      if (mod && event.key === "Enter") { event.preventDefault(); if (!event.repeat) act.primary(); return; }
      if (act.subagents !== undefined && isSubagentsShortcut(event)) { event.preventDefault(); act.subagents(); return; }
      if (typing) return;
      if (mod && event.key === ".") { event.preventDefault(); act.cancel(); return; }
      if (mod || event.altKey) return;
      const keys: Record<string, () => void> = {
        "[": () => act.step("previous"), "]": () => act.step("next"), Home: () => act.step("first"), End: () => act.step("last"),
        j: () => act.node("next"), k: () => act.node("previous"), f: act.fit, "?": act.help, ...(act.view === undefined ? {} : { m: act.view })
      };
      const run = keys[event.key];
      if (run !== undefined) { event.preventDefault(); run(); return; }
      // Only the node itself: a button on its card keeps its own Enter.
      const node = event.key === "Enter" || event.key === " " ? focusedMapNode(event.target) : undefined;
      if (node !== undefined) { event.preventDefault(); act.openNode(node); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
