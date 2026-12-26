import { isRecord } from "../util/shared-guards.js";
import { hiddenProblem, holdsHidden } from "./hidden-parts.js";
// Values the server hid in a saved point's state, for Edit state: one concern, pure. The server writes "[redacted]" in
// place of a secret (the whole value, or the part of a text that held it), at any depth, and masks it only in what it
// sends: the real value cannot be carried back. A fork writes each key of the step's output whole, so:
// - a key that holds a hidden value and is as it was is left out of the fork, and the server keeps its real value;
// - a key whose visible part changed would lose its hidden parts, so each needs a value the person types after choosing
//   Replace hidden value on its locked row (or the change to the key is undone);
// - a replaced hidden value goes into its key at its place, and the key is sent whole.
// "[redacted]" typed by the person stands for a hidden value and is not one itself: it is refused.


export const REDACTED = "[redacted]";

export interface HiddenValue {
  /** Where the hidden value sits: the step's key, then the nested keys, joined by dots. */
  readonly path: string;
  /** The step's key that holds it. */
  readonly key: string;
  /** The nested keys from that key down to the hidden value (none when the whole key is hidden). */
  readonly within: readonly string[];
  /** The value as the server sent it: text takes text when replaced, anything else takes JSON. */
  readonly kind: "text" | "json";
}

const put = (target: Record<string, unknown>, key: string, value: unknown) => {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
};

/** Whether a value holds "[redacted]" anywhere in it. */
export function holdsRedacted(value: unknown): boolean {
  if (typeof value === "string") return value.includes(REDACTED);
  if (Array.isArray(value)) return value.some(holdsRedacted);
  return isRecord(value) && Object.values(value).some(holdsRedacted);
}

function strip(value: Record<string, unknown>, at: readonly string[], hidden: { within: string[]; item: unknown }[]): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!holdsRedacted(item)) put(kept, key, item);
    else if (isRecord(item)) put(kept, key, strip(item, [...at, key], hidden));
    else hidden.push({ within: [...at, key], item });
  }
  return kept;
}

/** The step's output as it can be edited (each hidden value taken out), and where each hidden value sat. */
export function splitHidden(output: unknown): { readonly editable: unknown; readonly hidden: readonly HiddenValue[] } {
  if (!isRecord(output) || !holdsRedacted(output)) return { editable: output, hidden: [] };
  const editable: Record<string, unknown> = {}, hidden: HiddenValue[] = [];
  const kindOf = (item: unknown): HiddenValue["kind"] => typeof item === "string" ? "text" : "json";
  for (const [key, value] of Object.entries(output)) {
    if (!holdsRedacted(value)) { put(editable, key, value); continue; }
    if (!isRecord(value)) { hidden.push({ path: key, key, within: [], kind: kindOf(value) }); continue; }
    const found: { within: string[]; item: unknown }[] = [];
    put(editable, key, strip(value, [], found));
    for (const { within, item } of found) hidden.push({ path: [key, ...within].join("."), key, within, kind: kindOf(item) });
  }
  return { editable, hidden };
}

function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => same(item, b[index]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]));
  }
  return Object.is(a, b);
}

/** Whether the typed values change `key` from the editable output (a key left out of the values is not written). */
function changed(key: string, values: Record<string, unknown>, editable: unknown): boolean {
  return Object.hasOwn(values, key) && !(isRecord(editable) && Object.hasOwn(editable, key) && same(values[key], editable[key]));
}

function has(value: unknown, path: readonly string[]): boolean {
  if (path.length === 0) return true;
  return isRecord(value) && Object.hasOwn(value, path[0]!) && has(value[path[0]!], path.slice(1));
}

/** Whether the typed values put something other than an object where the hidden part's parents were: nothing of it is left to keep. */
function replacedAbove(item: HiddenValue, values: Record<string, unknown>): boolean {
  let held: unknown = values[item.key];
  for (const key of item.within.slice(0, -1)) {
    if (!isRecord(held)) return true;
    if (!Object.hasOwn(held, key)) return false;
    held = held[key];
  }
  return !isRecord(held);
}

/** A replacement's text as the value it stands for, or the plain words for why it cannot be one. */
export function replacementValue(item: HiddenValue, text: string): { readonly value: unknown } | { readonly problem: string } {
  if (text.includes(REDACTED)) return { problem: `${item.path}: ${REDACTED} stands for the hidden value. Type the value to use.` };
  if (text.trim() === "") return { problem: `Type a value for ${item.path}, or choose Keep hidden value.` };
  if (item.kind === "text") return { value: text };
  try { return { value: JSON.parse(text) as unknown }; } catch { return { problem: `${item.path} isn't valid JSON. Check for a missing quote, comma or bracket.` }; }
}

export interface HiddenPlan {
  /** The values to send (no key left when only hidden values would be written). */
  readonly values: Record<string, unknown>;
  /** The hidden values a fork would lose as typed: each needs Replace hidden value (or its key's change undone). */
  readonly needed: readonly HiddenValue[];
  /** Why the values cannot be sent, in plain words; undefined when they can. */
  readonly problem: string | undefined;
}

/**
 * What a fork sends for the typed values: a key holding a hidden value is left out while it is as it was and none of its
 * hidden values is replaced; else it is sent whole with each replacement at its place. `replacements` holds the text
 * typed for each replaced hidden value, by path.
 */
export function planHidden(typed: Record<string, unknown>, editable: unknown, hidden: readonly HiddenValue[], replacements: Readonly<Record<string, string>>): HiddenPlan {
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(typed)) put(values, key, value);
  const needed: HiddenValue[] = [];
  let problem: string | undefined;
  for (const key of new Set(hidden.map((item) => item.key))) {
    const items = hidden.filter((item) => item.key === key);
    const replaced = items.filter((item) => Object.hasOwn(replacements, item.path));
    if (!changed(key, typed, editable) && replaced.length === 0) { delete values[key]; continue; }
    for (const item of items) {
      if (item.within.length === 0) {
        if (!Object.hasOwn(replacements, item.path)) continue;
        const read = replacementValue(item, replacements[item.path]!);
        if ("problem" in read) problem ??= read.problem; else put(values, key, read.value);
        continue;
      }
      if (Object.hasOwn(values, key) && replacedAbove(item, values)) continue;
      if (!Object.hasOwn(replacements, item.path)) { if (!has(values, [key, ...item.within])) needed.push(item); continue; }
      const read = replacementValue(item, replacements[item.path]!);
      if ("problem" in read) { problem ??= read.problem; continue; }
      // The key is sent whole: a copy of what is typed (or the editable value when only a hidden part was replaced).
      const base = Object.hasOwn(values, key) ? values[key] : isRecord(editable) ? editable[key] : {};
      const copy = JSON.parse(JSON.stringify(base ?? {})) as Record<string, unknown>;
      let target = copy;
      for (const step of item.within.slice(0, -1)) {
        if (!isRecord(target[step])) put(target, step, {});
        target = target[step] as Record<string, unknown>;
      }
      put(target, item.within.at(-1)!, read.value);
      put(values, key, copy);
    }
  }
  if (needed.length > 0) {
    const first = needed[0]!;
    problem ??= `A fork writes ${first.key} whole, so its hidden ${needed.length === 1 ? "value" : "values"} (${needed.map((item) => item.path).join(", ")}) would be lost. Choose Replace hidden value to type ${needed.length === 1 ? "a new one" : "new ones"}, or undo your change to ${first.key}.`;
  }
  for (const key of Object.keys(values)) {
    // A name that the server hid stays as it is while what it holds does; the word is no name to write.
    if (key.includes(REDACTED) && !changed(key, typed, editable)) delete values[key];
    else if (key.includes(REDACTED) || holdsHidden(values[key])) problem ??= key.includes(REDACTED)
      ? hiddenProblem("This", { at: [key], why: "name" }) : hiddenProblem(key, { at: [], why: "typed" });
  }
  return { values, needed, problem };
}
