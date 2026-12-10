// Aggregated | Expanded (STUDIO-10X §6.5 header, Langfuse's two graph modes): one concern. It sits in the map's head only
// while a step of the turn shown ran more than once, and is one control with two choices, as the spec counts a
// segmented toggle: a WAI-ARIA radio group whose checked radio is the one Tab stop; ← → (or ↑ ↓) move the choice,
// Space or Enter picks the focused one. Aggregated draws each step once with ×N; Expanded lists each run of a repeated
// step on its card, in order, with its output. The choice is kept for this tab only (a per-viewer convenience).

import { useCallback, useState, type KeyboardEvent, type ReactElement } from "react";
import type { MapMode } from "./flow.js";

const KEY = "omega-studio.map-mode";

function readMode(): MapMode {
  try { return globalThis.sessionStorage?.getItem(KEY) === "expanded" ? "expanded" : "aggregated"; } catch { return "aggregated"; }
}

/** The map's mode, remembered for this tab (storage that throws or is empty reads as Aggregated). */
export function useMapMode(): [MapMode, (mode: MapMode) => void] {
  const [mode, setMode] = useState<MapMode>(readMode);
  const set = useCallback((next: MapMode) => {
    setMode(next);
    try { globalThis.sessionStorage?.setItem(KEY, next); } catch { /* kept in memory only */ }
  }, []);
  return [mode, set];
}

/** Whether any step of the turn shown ran more than once (the toggle shows only then). */
export function hasRepeats(repeats: ReadonlyMap<string, number> | undefined): boolean {
  return repeats !== undefined && repeats.size > 0;
}

export function MapModeToggle({ mode, setMode }: { readonly mode: MapMode; readonly setMode: (mode: MapMode) => void }): ReactElement {
  const pick = (next: MapMode, group: HTMLElement | null) => {
    setMode(next);
    group?.querySelector<HTMLElement>(`[data-mode="${next}"]`)?.focus();
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      pick(mode === "aggregated" ? "expanded" : "aggregated", event.currentTarget);
      return;
    }
    if (event.key !== " " && event.key !== "Enter") return;
    const choice = (event.target as HTMLElement).closest<HTMLElement>('[role="radio"]');
    if (choice === null) return;
    event.preventDefault();
    pick(choice.dataset.mode === "expanded" ? "expanded" : "aggregated", event.currentTarget);
  };
  const item = (value: MapMode, words: string, title: string) => (
    <div role="radio" className="view-toggle-item" aria-checked={mode === value} tabIndex={mode === value ? 0 : -1} data-mode={value}
      data-testid={`map-mode-${value}`} title={title} onClick={() => setMode(value)}>
      {words}
    </div>
  );
  return (
    <div className="view-toggle map-mode" role="radiogroup" aria-label="Steps that ran more than once" data-testid="map-mode" onKeyDown={onKey}>
      {item("aggregated", "Aggregated", "Each step once, with how many times it ran")}
      {item("expanded", "Expanded", "Each run of a step that ran more than once, in order")}
    </div>
  );
}
