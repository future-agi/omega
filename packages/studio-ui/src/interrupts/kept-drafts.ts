// Drafts kept per question. What a person typed or chose for a waiting question (an approval's reason and its unchecked
// calls, a wait's answer, its mode and its Command) lives here, by the question's id, rather than in the card that shows
// it: the card is replaced when another question is chosen, and the story or the panel is left and opened again. A draft
// goes when its question is decided, or when the person clears it. A run asks what still waits again, under a new id, each
// time another of its questions is decided or it goes on after a stop: the draft goes along to the question that asks the
// same at the same place, and never to one that asks something else (followQuestions).

import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";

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

interface Asked {
  /** Where it is asked: the run, the step and what the step asks with. */
  readonly place: string;
  /** All a person decides about: what is asked in words, the input, and what may be changed or answered. */
  readonly what: string;
  readonly kind: StudioInterrupt["kind"];
  readonly checkpointId: string;
  /** "over": gone, and its draft was carried on or told of. */
  state: "waits" | "gone" | "decided" | "over";
  /** When the page learned that it no longer waits. */
  stoppedAt: number | undefined;
  /** Tool calls that waited at the same time. */
  readonly beside: Set<string>;
}
const questions = new Map<string, Asked>();
/** The question a draft came from, by the question that has it now. */
const carriedFrom = new Map<string, string>();
/** Questions at a place where a draft was made for another request. */
const startedAnew = new Set<string>();

/** One text for equal JSON, whatever the order of its keys. */
const same = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item) ?? "";
const field = (item: StudioInterrupt, key: string): unknown => Object.hasOwn(item, key) ? (item as unknown as Record<string, unknown>)[key] : undefined;
const askedBy = (item: StudioInterrupt): Asked => ({
  // A model names a call anew each time it is asked, so a tool call's place is its tool; the arguments are in `what`.
  place: JSON.stringify([item.runId, item.kind, item.nodeId, field(item, "childNodeId") ?? null, item.kind === "tool" ? item.tool?.toolName ?? "" : item.key]),
  what: same([item.label, item.reason, item.input, item.answerSchema, item.tool?.inputSchema ?? null, field(item, "inputSchema") ?? null, field(item, "allowedDecisions") ?? null]),
  kind: item.kind, checkpointId: item.checkpointId, state: "waits", stoppedAt: undefined, beside: new Set()
});
/** Whether two questions of one place were asked side by side (copies of one step), so that neither is the other asked again. */
const sideBySide = (id: string, one: Asked, other: Asked): boolean => one.kind === "tool" ? other.beside.has(id) : one.checkpointId === other.checkpointId;
const drafted = (id: string) => draftedIds([id]).length > 0;

/**
 * Follows the project's questions: `pending` is all that waits, `known` holds what was decided. A draft of a question that is
 * asked again moves to the new one when that asks the same and is the only one that does; else the new one is told that the
 * draft was for another request, and starts as it was asked. A decided question's draft is forgotten.
 */
export function followQuestions(pending: readonly StudioInterrupt[], known: Readonly<Record<string, StudioInterrupt>> = {}): void {
  const closed = (id: string) => Object.hasOwn(known, id) && known[id]!.status !== "pending" ? known[id]!.status : undefined;
  const waits = pending.filter((item) => item.status === "pending" && closed(item.id) === undefined);
  const now = new Set(waits.map((item) => item.id));
  const decided: string[] = [];
  for (const [id, asked] of questions) {
    if (now.has(id)) { asked.state = "waits"; asked.stoppedAt = undefined; continue; }
    if (asked.state === "waits") asked.stoppedAt = Date.now();
    if (closed(id) === "resolved" && asked.state !== "decided") { asked.state = "decided"; decided.push(id); }
    else if (asked.state === "waits") asked.state = "gone";
  }
  for (const item of waits) {
    if (questions.has(item.id)) continue;
    const asked = askedBy(item);
    for (const [id, other] of questions) if (other.state === "waits" && other.place === asked.place) { asked.beside.add(id); other.beside.add(item.id); }
    questions.set(item.id, asked);
  }
  let any = false;
  for (const [id, asked] of questions) {
    if (asked.state !== "gone" || !drafted(id)) continue;
    const here = [...questions].filter(([other, item]) => other !== id && item.place === asked.place);
    const again = here.filter(([, item]) => item.state === "waits" && !sideBySide(id, asked, item));
    if (again.length === 0) continue;
    asked.state = "over"; any = true;
    const alike = again.filter(([other, item]) => item.what === asked.what && !drafted(other));
    const copies = here.some(([, item]) => item.what === asked.what && sideBySide(id, asked, item));
    if (alike.length !== 1 || copies) { for (const [other] of again) if (!drafted(other)) startedAnew.add(other); continue; }
    const to = alike[0]![0];
    for (const [key, slot] of [...slots]) if (key.startsWith(`${id}\u0000`)) { slots.delete(key); slots.set(`${to}${key.slice(id.length)}`, slot); }
    carriedFrom.set(to, id);
  }
  clearDrafts(decided);
  if (any) changed();
}

/** The question that asks now what `id` asked: itself, or the one of `open` that asks the same again at the same place. */
export function askedNow(id: string | undefined, open: readonly StudioInterrupt[]): string | undefined {
  if (id === undefined || open.some((item) => item.id === id)) return id;
  const before = questions.get(id);
  if (before === undefined) return id;
  const again = open.filter((item) => { const asked = askedBy(item); return asked.place === before.place && asked.what === before.what; });
  return again.length === 1 ? again[0]!.id : id;
}

/** Whether two questions are asked at the same step of one run, and whether they ask the same there. */
export function asksAtOnePlace(one: StudioInterrupt, other: StudioInterrupt): boolean { return askedBy(one).place === askedBy(other).place; }
export function asksTheSame(one: StudioInterrupt, other: StudioInterrupt): boolean { return asksAtOnePlace(one, other) && askedBy(one).what === askedBy(other).what; }
/** When the page learned that this question no longer waits; undefined while it does. */
export function stoppedWaitingAt(id: string): number | undefined { return questions.get(id)?.stoppedAt; }

/** The question this one's draft was carried from, when it was. */
export function useDraftCameFrom(id: string | undefined): string | undefined {
  return useSyncExternalStore(subscribe, () => id === undefined ? undefined : carriedFrom.get(id), () => undefined);
}
/** Whether a draft at this question's place was made for another request, so that it is not used here. */
export function useStartedAnew(id: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => id !== undefined && startedAnew.has(id), () => false);
}

/** Forgets every draft (the tests' reset between cases). */
export function clearAllDrafts(): void {
  questions.clear(); carriedFrom.clear(); startedAnew.clear();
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
