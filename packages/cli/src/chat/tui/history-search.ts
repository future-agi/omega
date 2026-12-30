/**
 * I7 — the search in the earlier messages (Ctrl-R). Pure state + action helpers; the Composer owns the tiny bit of React
 * state, and `components/HistoryMenu.tsx` draws the list above the message box. As in every list, typing searches at once and
 * Down goes on; the newest message stands first, and the search chord again (Ctrl-R unless rebound) goes to the next older one
 * too. Enter puts the message into the box (it is NOT sent — the person can still change it); Esc / Ctrl-G / Ctrl-C leave the
 * draft as it was.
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
export type HistorySearchText = (entry: string, at: number) => string;

/** An entry with a paste in it: two of them can read the same and hold other pastes. */
const HOLDS_PASTE = /\[(?:pasted |\d[\d,]* pasted )/iu;

/**
 * The places in `history` of the messages that hold every typed word, newest first. A message that was sent again stands there
 * once, as its newest.
 */
export function historySearchPlaces(history: readonly string[], query: string, searchText?: HistorySearchText): readonly number[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const seen = new Set<string>();
  const places: number[] = [];
  for (let at = history.length - 1; at >= 0; at -= 1) {
    const entry = history[at]!;
    const low = (searchText?.(entry, at) ?? entry).toLowerCase();
    if (!words.every((word) => low.includes(word)) || seen.has(entry)) continue;
    if (!HOLDS_PASTE.test(entry)) seen.add(entry);
    places.push(at);
  }
  return places;
}

/** The newest-first `skip`-th history entry that holds the words of `query`, if any. */
export function historySearchMatch(history: readonly string[], state: HistorySearchState, searchText?: HistorySearchText): string | undefined {
  const index = historySearchPlaces(history, state.query, searchText)[state.skip];
  return index === undefined ? undefined : history[index];
}

export type HistorySearchAction =
  | { readonly kind: "update"; readonly state: HistorySearchState }
  | { readonly kind: "accept"; readonly value: string; readonly index?: number }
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
 * Folds one keypress over an ACTIVE search:
 *  - printable chars extend the query (the mark goes back to the newest entry)
 *  - Down and the search chord (Ctrl-R unless rebound) go to the next older one, Up to the next newer one; they stop at the ends
 *  - Backspace shrinks the query, Ctrl-U clears it
 *  - Enter accepts the marked one (or the raw query when nothing matches, so typed text isn't lost)
 *  - Esc / Ctrl-G / Ctrl-C cancels
 *  - Left / Right / Tab accept the marked one too, for the hands that know them from a shell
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
  if (key.downArrow || (key.ctrl === step.ctrl && key.meta === step.meta && input === step.input)) {
    const next = { query: state.query, skip: state.skip + 1 };
    // Clamp: only advance when an older match actually exists.
    return historySearchMatch(history, next, options.searchText) !== undefined ? { kind: "update", state: next } : { kind: "none" };
  }
  if (key.escape || (key.ctrl && (input === "g" || input === "c"))) {
    return { kind: "cancel" };
  }
  if (key.upArrow) {
    return state.skip === 0 ? { kind: "none" } : { kind: "update", state: { query: state.query, skip: state.skip - 1 } };
  }
  if (key.ctrl && input === "u") {
    return { kind: "update", state: { query: "", skip: 0 } };
  }
  if (key.return || key.tab || key.leftArrow || key.rightArrow) {
    const index = historySearchPlaces(history, state.query, options.searchText)[state.skip];
    return index === undefined ? { kind: "accept", value: state.query } : { kind: "accept", value: history[index]!, index };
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
