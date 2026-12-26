// Drafts kept per question. What a person typed or chose for a waiting question (an approval's reason and its unchecked
// calls, a wait's answer, its mode and its Command) lives here, by the question's id, rather than in the card that shows
// it: the card is replaced when another question is chosen, and the story or the panel is left and opened again. A draft
// goes when its question is decided or withdrawn, or when the person clears it.

import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";

interface Slot { readonly value: unknown; /** Equal to what the form starts with: nothing typed or chosen. */ readonly blank: boolean }

const slots = new Map<string, Slot>();
const listeners = new Set<() => void>();
let version = 0;
/** Starts the name of a slot that says how a form is shown (its editor open, Raw JSON): kept like the rest, and nothing typed. */
export const VIEW = "view:";
const keyOf = (id: string, slot: string) => `${id}\u0000${slot}`;
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const changed = () => { version += 1; for (const listener of [...listeners]) listener(); };

/** `useState` for one slot of one question's draft; the value survives the form that holds it. */
export function useKept<T>(id: string, slot: string, initial: () => T): [T, (next: T | ((now: T) => T)) => void] {
  const key = keyOf(id, slot);
  const start = useRef<{ readonly key: string; readonly value: T } | undefined>(undefined);
  if (start.current === undefined || start.current.key !== key) start.current = { key, value: initial() };
  const entry = useSyncExternalStore(subscribe, () => slots.get(key), () => undefined);
  const value = entry === undefined ? start.current.value : entry.value as T;
  const set = useCallback((next: T | ((now: T) => T)) => {
    const now = slots.has(key) ? slots.get(key)!.value as T : start.current!.value;
    const value = typeof next === "function" ? (next as (now: T) => T)(now) : next;
    slots.set(key, { value, blank: JSON.stringify(value) === JSON.stringify(start.current!.value) });
    changed();
  }, [key]);
  return [value, set];
}

/** Ids among `ids` whose draft holds something typed or chosen. */
export function draftedIds(ids: readonly string[]): readonly string[] {
  return ids.filter((id) => { for (const [key, slot] of slots) if (key.startsWith(`${id}\u0000`) && !key.startsWith(keyOf(id, VIEW)) && !slot.blank) return true; return false; });
}

/** The drafted ids among `ids`, as they change. */
export function useDrafted(ids: readonly string[]): readonly string[] {
  const seen = useSyncExternalStore(subscribe, () => version, () => 0);
  const joined = ids.join("\u0001");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => draftedIds(ids), [seen, joined]);
}

/** Forgets these questions' drafts (sent, withdrawn, or cleared by the person). */
export function clearDrafts(ids: readonly string[]): void {
  let any = false;
  for (const key of [...slots.keys()]) if (ids.some((id) => key.startsWith(`${id}\u0000`))) { slots.delete(key); any = true; }
  if (any) changed();
}

/** Forgets every draft (the tests' reset between cases). */
export function clearAllDrafts(): void {
  if (slots.size === 0) return;
  slots.clear();
  changed();
}

/**
 * What a question's draft holds, in words, for its card once the question is withdrawn (a rejected approval ends its
 * run): a typed reason, else a typed raw answer; undefined when nothing was typed.
 */
export function draftWords(id: string): string | undefined {
  for (const name of ["reason", "text"]) {
    const slot = slots.get(keyOf(id, name));
    if (slot !== undefined && !slot.blank && typeof slot.value === "string" && slot.value.trim() !== "") return slot.value.trim();
  }
  return undefined;
}

/** The draft of one question, as it changes: its words (or none). */
export function useDraftWords(id: string): string | undefined {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return draftWords(id);
}
