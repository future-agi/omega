// Light, dark or the system's choice: one concern. The choice is a per-viewer convenience kept in
// localStorage (index.html applies it before the first paint); without storage the page follows the system.
// A host that frames the page (omega-embed/1) may set it with requestThemeChoice, before or after mount.

import { useCallback, useEffect, useState } from "react";

export type ThemeChoice = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "omega-studio-theme";
const ORDER: readonly ThemeChoice[] = ["system", "light", "dark"];

export function readThemeChoice(): ThemeChoice {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch { return "system"; }
}

export function applyThemeChoice(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") delete root.dataset.theme; else root.dataset.theme = choice;
  try {
    if (choice === "system") window.localStorage.removeItem(THEME_STORAGE_KEY); else window.localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch { /* storage is off: the choice lasts until reload */ }
}

const darkQuery = () => window.matchMedia("(prefers-color-scheme: dark)");

const THEME_REQUEST_EVENT = "omega-studio-theme-request";
let requested: ThemeChoice | undefined;

/** Sets the theme from outside the header's toggle (a host's `embed.theme`); a page not yet mounted starts with it. */
export function requestThemeChoice(choice: ThemeChoice): void {
  requested = choice;
  applyThemeChoice(choice);
  window.dispatchEvent(new CustomEvent<ThemeChoice>(THEME_REQUEST_EVENT, { detail: choice }));
}

export function resolveTheme(choice: ThemeChoice): ResolvedTheme {
  if (choice !== "system") return choice;
  return darkQuery().matches ? "dark" : "light";
}

export function nextThemeChoice(choice: ThemeChoice): ThemeChoice {
  return ORDER[(ORDER.indexOf(choice) + 1) % ORDER.length]!;
}

export function useTheme(): { readonly choice: ThemeChoice; readonly resolved: ResolvedTheme; readonly cycle: () => void } {
  const [choice, setChoice] = useState<ThemeChoice>(() => requested ?? readThemeChoice());
  useEffect(() => {
    const follow = (event: Event) => setChoice((event as CustomEvent<ThemeChoice>).detail);
    window.addEventListener(THEME_REQUEST_EVENT, follow);
    return () => window.removeEventListener(THEME_REQUEST_EVENT, follow);
  }, []);
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme(choice));
  useEffect(() => {
    applyThemeChoice(choice);
    setResolved(resolveTheme(choice));
    const query = darkQuery();
    const follow = () => setResolved(resolveTheme(choice));
    query.addEventListener("change", follow);
    return () => query.removeEventListener("change", follow);
  }, [choice]);
  const cycle = useCallback(() => setChoice((current) => nextThemeChoice(current)), []);
  return { choice, resolved, cycle };
}
