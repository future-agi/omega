// Story or map below 1280 px (STUDIO-10X §6.3 widths): one concern. At every width below 1280 px, and whichever of the
// two shows, a Story / Map segmented toggle in the header (`m` flips it): one control, a radio group with one Tab stop
// whose arrows move between its choices. When the run has a thread, History is a third choice in the same group. One
// form at every width, so the map needs no way back of its own. Never a bar over the story.

import type { KeyboardEvent, ReactElement, RefObject } from "react";
import "../calls/calls.css";

/** From this width the story and the map can share the window (Timing's sheet); narrower, one shows at a time. */
export const SEGMENTED_QUERY = "(min-width: 1024px)";

export interface ViewToggleProps {
  readonly mapOpen: boolean;
  readonly setMapOpen: (open: boolean) => void;
  /** 1024-1279 px rather than a phone's width. */
  readonly segmented: boolean;
  /** The Map radio, so focus can come back to it. */
  readonly mapButton: RefObject<HTMLElement>;
  /** History in the group, when the run has a thread to read; `shown` while its drawer is open. */
  readonly history?: { readonly shown: boolean; readonly toggle: () => void } | undefined;
  /** The run has no chat, so no History: one short line says so beside the switch, as the map's head does at 1440. */
  readonly noHistory?: boolean;
}

type Choice = "story" | "map" | "history";
const TESTID: Record<Choice, string> = { story: "view-story", map: "map-open", history: "history-open" };

export function ViewToggle({ mapOpen, setMapOpen, segmented, mapButton, history, noHistory }: ViewToggleProps): ReactElement {
  // One control, as the spec counts a segmented toggle ("Map | Timing" is 1): the WAI-ARIA radio group, whose checked
  // radio is the one Tab stop; ← → (or ↑ ↓) move the choice, Space or Enter picks the focused one.
  const checked: Choice = history?.shown === true ? "history" : mapOpen ? "map" : "story";
  const choices: Choice[] = history === undefined ? ["story", "map"] : ["story", "map", "history"];
  // A click on History toggles its drawer; Story or Map closes it first.
  const click = (choice: Choice) => {
    if (choice === "history") { history?.toggle(); return; }
    if (history?.shown === true) {
      history.toggle();
      // Below 1024 px closing it gives the map's place back to the story (narrow-drawers.ts); Map then shows the map.
      if (choice === "map" && !segmented) { globalThis.setTimeout(() => setMapOpen(true), 0); return; }
    }
    setMapOpen(choice === "map");
  };
  const pick = (choice: Choice, group: HTMLElement) => {
    if (choice !== checked) click(choice);
    group.querySelector<HTMLElement>(`[data-testid="${TESTID[choice]}"]`)?.focus();
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0) {
      event.preventDefault();
      pick(choices[(choices.indexOf(checked) + step + choices.length) % choices.length]!, event.currentTarget);
      return;
    }
    if (event.key !== " " && event.key !== "Enter") return;
    const choice = (event.target as HTMLElement).closest<HTMLElement>('[role="radio"]')?.dataset.choice as Choice | undefined;
    if (choice === undefined) return;
    event.preventDefault();
    pick(choice, event.currentTarget);
  };
  const item = (choice: Choice, words: string, title: string) => (
    <div role="radio" className={`view-toggle-item${choice === "history" ? " view-toggle-history" : ""}`} aria-checked={checked === choice}
      tabIndex={checked === choice ? 0 : -1} data-testid={TESTID[choice]} data-choice={choice} title={title}
      ref={choice === "map" ? mapButton as RefObject<HTMLDivElement> : undefined} onClick={() => click(choice)}>
      {words}
    </div>
  );
  return (<>
    <div className="view-toggle" role="radiogroup" aria-label={history === undefined ? "Show the story or the map" : "Show the story, the map or the history"}
      data-testid="view-toggle" onKeyDown={onKey}>
      {item("story", "Story", "Story (m)")}
      {item("map", "Map", "Map (m)")}
      {history !== undefined && item("history", "History", "The chat's checkpoints")}
    </div>
    {noHistory === true && history === undefined && <span className="view-no-history quiet" data-testid="view-no-history">No History: this run has no chat.</span>}
  </>);
}
