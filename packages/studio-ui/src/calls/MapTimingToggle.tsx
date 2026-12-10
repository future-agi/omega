// `[Map | Timing | History]` in the map's header (STUDIO-10X §6.5 header, §6.14): one concern. One control (the spec's
// budget counts a segmented toggle as one of the 14): a WAI-ARIA radio group whose checked choice is its one Tab stop;
// ← → (or ↑ ↓) move the choice, Space or Enter picks the focused one. A click on the shown Timing or History goes back
// to the map, as Shift+T does for Timing from anywhere but a field. Timing is there only when a turn is shown and the
// server serves trace trees, History only when the run has a thread (calm rule 5: absent, never greyed; the group's name
// then names only the map and its timing, and the map's head says why). While the run record is in the map's place, or
// the map is shown with the conversations list open and no History to offer, the group is out of sight but mounted
// (calls.css): those states keep within the budget, Shift+T still works, and once Timing or History is shown the group is
// there to go back. A chat's History stays in sight with the list open, as on a phone, so it is reachable before and after
// its drawer.

import { useEffect, useRef, type KeyboardEvent, type ReactElement } from "react";
import { ownsModalFocus } from "../app/modal-stack.js";
import "./calls.css";

/** A choice beside the map: whether it is shown, and the toggle that shows it or brings the map back. */
export interface MapView {
  readonly shown: boolean;
  readonly toggle: () => void;
}

export interface MapTimingToggleProps {
  /**
   * Timing, once a turn is shown and the server serves its trace. The earlier two-prop form is still taken: `timing` as
   * whether Timing is shown, with `toggle` beside it.
   */
  readonly timing?: MapView | boolean | undefined;
  /** With a boolean `timing`: what shows Timing or brings the map back. */
  readonly toggle?: () => void;
  /** The thread's History, when the run has a thread to read. */
  readonly history?: MapView | undefined;
  /** Timing alone (no Map or History choice): the header's Story | Map | History has them below 1280 px. */
  readonly alone?: boolean;
}

type Choice = "map" | "timing" | "history";

function useShiftT(toggle: (() => void) | undefined): void {
  const latest = useRef(toggle);
  latest.current = toggle;
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (latest.current === undefined) return;
      if (event.defaultPrevented || event.key !== "T" || !event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable=true]")) return;
      if (!ownsModalFocus(document.body)) return;
      event.preventDefault();
      latest.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}

export function MapTimingToggle({ timing: given, toggle, history, alone = false }: MapTimingToggleProps): ReactElement {
  const timing: MapView | undefined = typeof given === "boolean" ? (toggle === undefined ? undefined : { shown: given, toggle }) : given;
  useShiftT(timing?.toggle);
  const checked: Choice = timing?.shown === true ? "timing" : history?.shown === true ? "history" : "map";
  const choices: Choice[] = ["map", ...(timing !== undefined ? ["timing" as const] : []), ...(history !== undefined ? ["history" as const] : [])];
  // A click: Map closes what is in its place; Timing and History toggle (shown again, the map comes back).
  const click = (choice: Choice) => {
    if (choice === "timing") timing?.toggle();
    else if (choice === "history") history?.toggle();
    else if (checked === "timing") timing?.toggle();
    else if (checked === "history") history?.toggle();
  };
  const pick = (choice: Choice, group: HTMLElement) => {
    if (choice !== checked) click(choice);
    group.querySelector<HTMLElement>(`[data-view="${choice}"]`)?.focus();
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      const from = choices.indexOf(checked);
      pick(choices[(from + step + choices.length) % choices.length]!, event.currentTarget);
      return;
    }
    if (event.key !== " " && event.key !== "Enter") return;
    const choice = (event.target as HTMLElement).closest<HTMLElement>('[role="radio"]')?.dataset.view as Choice | undefined;
    if (choice === undefined) return;
    event.preventDefault();
    pick(choice, event.currentTarget);
  };
  const item = (choice: Choice, words: string, testid: string, title: string) => (
    <div role="radio" className="view-toggle-item map-view" aria-checked={checked === choice} tabIndex={checked === choice ? 0 : -1}
      data-view={choice} data-testid={testid} title={title} onClick={() => click(choice)}>
      {words}
    </div>
  );
  // Alone, Timing is one on/off choice: a pressed button, not a radio group of one that unchecks itself.
  if (alone) return (
    <div className="view-toggle map-timing-toggle" data-testid="map-views" data-shown={checked}>
      <button type="button" className="view-toggle-item map-view" aria-pressed={checked === "timing"} data-testid="map-timing-toggle"
        title="Timing (Shift+T)" onClick={timing?.toggle}>Timing</button>
    </div>
  );
  return (
    <div className="view-toggle map-timing-toggle" role="radiogroup" data-testid="map-views" data-shown={checked} onKeyDown={onKey}
      aria-label={history === undefined ? "Show the map or its timing" : "Show the map, its timing or its history"}
      data-history={history === undefined ? undefined : true}>
      {item("map", "Map", "map-view-map", "The map")}
      {timing !== undefined && item("timing", "Timing", "map-timing-toggle", "Timing (Shift+T)")}
      {history !== undefined && item("history", "History", "map-history-tab", "The chat's checkpoints")}
    </div>
  );
}
