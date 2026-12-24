/**
 * I7 — reverse history search (Ctrl-R), readline-style. Pure state + action helpers; the Composer
 * owns the tiny bit of React state and renders the `(reverse-i-search)` row. Matching is a simple
 * case-insensitive substring scan from the NEWEST entry backward; pressing the search chord again
 * (Ctrl-R unless rebound) steps to the next-older match. Enter loads the match into the composer (it
 * does NOT submit — the user can still edit); Esc / Ctrl-G / Ctrl-C cancel back to the untouched draft.
 */

import type { KeyBindingSpec } from "./keymap.js";

export interface HistorySearchState {
  /** The typed search query (may be empty right after Ctrl-R). */
  readonly query: string;
  /** How many matches (newest-first) to skip — incremented by repeated Ctrl-R. */
  readonly skip: number;
}

/**
 * The text a history entry is searched by. An entry can hold a collapsed paste token; the caller
 * maps it to the expanded text so the paste's content is searchable, while the entry itself is
 * what a match returns and recalls.
 */
export type HistorySearchText = (entry: string) => string;

/** The newest-first `skip`-th history entry containing `query` (case-insensitive), if any. */
export function historySearchMatch(
  history: readonly string[],
  state: HistorySearchState,
  searchText?: HistorySearchText
): string | undefined {
  const needle = state.query.toLowerCase();
  let remaining = state.skip;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i]!;
    if (needle.length === 0 || (searchText?.(entry) ?? entry).toLowerCase().includes(needle)) {
      if (remaining === 0) return entry;
      remaining -= 1;
    }
  }
  return undefined;
}

export type HistorySearchAction =
  | { readonly kind: "update"; readonly state: HistorySearchState }
  | { readonly kind: "accept"; readonly value: string }
  | { readonly kind: "cancel" }
  | { readonly kind: "none" };

/** Minimal key slice — mirrors the Composer's `ComposerKey` shape so callers pass it straight through. */
interface SearchKey {
  readonly return: boolean;
  readonly escape: boolean;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly backspace: boolean;
  readonly delete: boolean;
  readonly upArrow: boolean;
  readonly downArrow: boolean;
  readonly leftArrow: boolean;
  readonly rightArrow: boolean;
  readonly tab: boolean;
}

const DEFAULT_STEP_BINDING: KeyBindingSpec = { ctrl: true, meta: false, input: "r" };

export interface HistorySearchOptions {
  /** The chord that opened the search; pressing it again steps to the next-older match. */
  readonly stepBinding?: KeyBindingSpec;
  readonly searchText?: HistorySearchText;
}

/**
 * Folds one keypress over an ACTIVE search. Semantics (readline `reverse-search-history`):
 *  - printable chars extend the query (match restarts at the newest entry)
 *  - the search chord (Ctrl-R unless rebound) steps to the next-older match (clamped: stepping past
 *    the last match keeps it)
 *  - Backspace shrinks the query
 *  - Enter accepts the current match (or the raw query when nothing matches, so typed text isn't lost)
 *  - Esc / Ctrl-G / Ctrl-C cancels
 *  - arrows / Tab accept the current match and hand the key back to normal editing
 */
export function historySearchAction(
  state: HistorySearchState,
  input: string,
  key: SearchKey,
  history: readonly string[],
  options: HistorySearchOptions = {}
): HistorySearchAction {
  const step = options.stepBinding ?? DEFAULT_STEP_BINDING;
  // The step chord is checked first: once the editor action moves off ctrl+g, ctrl+g can be it.
  if (key.ctrl === step.ctrl && key.meta === step.meta && input === step.input) {
    const next = { query: state.query, skip: state.skip + 1 };
    // Clamp: only advance when an older match actually exists.
    return historySearchMatch(history, next, options.searchText) !== undefined ? { kind: "update", state: next } : { kind: "none" };
  }
  if (key.escape || (key.ctrl && (input === "g" || input === "c"))) {
    return { kind: "cancel" };
  }
  if (key.return || key.tab || key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
    const match = historySearchMatch(history, state, options.searchText);
    return { kind: "accept", value: match ?? state.query };
  }
  if (key.backspace || key.delete) {
    if (state.query.length === 0) return { kind: "cancel" };
    return { kind: "update", state: { query: state.query.slice(0, -1), skip: 0 } };
  }
  if (!key.ctrl && !key.meta && input.length > 0 && ![...input].some((ch) => (ch.codePointAt(0) ?? 0) < 0x20 || ch === "\x7f")) {
    return { kind: "update", state: { query: state.query + input, skip: 0 } };
  }
  return { kind: "none" };
}

/** The muted status row rendered while searching, e.g. `(reverse-i-search)`fix`: fix the tests`. */
export function historySearchHint(history: readonly string[], state: HistorySearchState, searchText?: HistorySearchText): string {
  const match = historySearchMatch(history, state, searchText);
  const shown = match === undefined ? "no match" : match.replace(/\n/g, "⏎");
  return `(reverse-i-search)\`${state.query}\`: ${shown}`;
}
