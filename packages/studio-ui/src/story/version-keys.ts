// alt+← / alt+→ on the story (STUDIO-10X §6.4 item 2, §10 "Story"): the versions switcher's keys, one concern. They act
// on the turn the keyboard is in (focus inside it), else the turn the map shows, else the last turn shown, and step
// through that turn's versions as its ◂ ▸ do. A turn with no version that way leaves the keys to the browser (alt+←
// is Back in some browsers), and so does a key typed in a field (alt+← moves the caret there).

import { useEffect, useRef } from "react";
import { keysReach } from "../app/modal-stack.js";
import type { Turn, TurnVersion } from "./turn-model.js";
import { keepSwitcherFocus } from "./VersionsSwitcher.js";

export type VersionMove = "previous" | "next";

interface Shown {
  readonly turn: Turn;
  readonly version: TurnVersion;
}

/**
 * The run a version move shows: the version before or after the one shown of the turn the keys act on (`focusedTurn`,
 * the number of the turn focus is in; else the turn whose shown version is `selectedRunId`; else the last turn shown).
 * Undefined when that turn has no version that way.
 */
export function versionTarget(shown: readonly Shown[], focusedTurn: number | undefined, selectedRunId: string | undefined, move: VersionMove): string | undefined {
  const at = (focusedTurn === undefined ? undefined : shown.find(({ turn }) => turn.number === focusedTurn))
    ?? (selectedRunId === undefined ? undefined : shown.find(({ version }) => version.runId === selectedRunId))
    ?? shown.at(-1);
  if (at === undefined) return undefined;
  const index = at.turn.versions.findIndex((version) => version.runId === at.version.runId);
  if (index < 0) return undefined;
  return at.turn.versions[move === "previous" ? index - 1 : index + 1]?.runId;
}

/** Whether a key event is alt+← or alt+→ alone, and which. */
export function versionMove(event: Pick<KeyboardEvent, "key" | "altKey" | "metaKey" | "ctrlKey" | "shiftKey">): VersionMove | undefined {
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return undefined;
  return event.key === "ArrowLeft" ? "previous" : event.key === "ArrowRight" ? "next" : undefined;
}

/** The page's alt+← / alt+→ for the turns shown; off while something else holds the story's place (the step view). */
export function useVersionKeys(shown: readonly Shown[], selectedRunId: string | undefined, show: (runId: string) => void, on: boolean): void {
  const state = useRef({ shown, selectedRunId, show, on });
  state.current = { shown, selectedRunId, show, on };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const move = versionMove(event);
      const now = state.current;
      if (move === undefined || event.defaultPrevented || !now.on || !keysReach()) return;
      const target = event.target as HTMLElement | null;
      if (target !== null && target.closest("input, textarea, select, [contenteditable=true], [role=dialog]") !== null) return;
      const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-testid="turn"]')?.dataset.turn;
      const runId = versionTarget(now.shown, focused === undefined ? undefined : Number(focused), now.selectedRunId, move);
      if (runId === undefined) return;
      event.preventDefault();
      // Focus was in that turn, which is drawn again for the version shown: it goes to the turn's switcher, not the page.
      if (focused !== undefined) keepSwitcherFocus(Number(focused));
      now.show(runId);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
