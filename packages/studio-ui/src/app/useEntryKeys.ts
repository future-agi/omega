// The entry view's keyboard paths (UX spec §7): Mod+Enter runs or continues, Mod+. cancels, [ ] Home End move
// along the steps, j k move between nodes and Enter opens one, f fits the graph, Esc closes the panel, ?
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
  readonly openNode: () => void;
  readonly fit: () => void;
  readonly escape: () => void;
  readonly help: () => void;
  /** `m`: the story or the map (below 1280 px), or the map's focus; absent where a screen has one view. */
  readonly view?: () => void;
  /** Alt+S: the Subagents panel of the turn shown; absent where a screen has none. */
  readonly subagents?: () => void;
}

export const ENTRY_SHORTCUTS: ReadonlyArray<readonly [string, string]> = [
  ["Mod+Enter", "Run, or Continue a paused or interrupted run"],
  ["Mod+.", "Cancel a running turn, or stop a paused one"],
  ["[ and ]", "Previous and next step"],
  ["Home and End", "First and latest step"],
  ["Alt+← and Alt+→", "Previous and next version of a turn"],
  ["j and k", "Next and previous node"],
  ["Enter", "Open the selected node"],
  ["f", "Fit the graph to the screen"],
  ["m", "Story or map (narrower windows); the map, when both show"],
  ["\\", "Show or hide the chats"],
  [SUBAGENTS_SHORTCUT, "Subagents of the turn shown"],
  ["Esc", "Close the panel"],
  ["?", "Show these shortcuts"]
];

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
      if (mod && event.key === "Enter") { event.preventDefault(); act.primary(); return; }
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
      if (event.key === "Enter" && (target === null || typeof target.closest !== "function" || target.closest("button, a, summary, [role=tab]") === null)) { event.preventDefault(); act.openNode(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
