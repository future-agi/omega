// What changed between two checkpoints of one run, as JSON: one concern. A workflow's checkpoint holds every step so far,
// so the next one is the same text plus a step; its difference is only what is new. `applyDifference` gives back a value
// with the same JSON text (key order included); the caller checks that before it keeps a difference (runs/checkpoint-rows.ts).

import type { JsonValue } from "@omega/core";

/**
 * How one value became another:
 * - `v`: replaced by this value;
 * - `a` and `t`: a list that keeps its first `a` items and then has the items `t`;
 * - `o`: an object with these keys changed or added, `r` removed, and `k` its key order when the default one (the keys it
 *   had, then the added ones) is not it.
 */
export interface JsonDifference {
  readonly v?: JsonValue;
  readonly a?: number;
  readonly t?: readonly JsonValue[];
  readonly o?: Readonly<Record<string, JsonDifference>>;
  readonly r?: readonly string[];
  readonly k?: readonly string[];
}

/** Objects nested deeper than this are compared whole: a checkpoint's own parts are well above it. */
const DEEPEST = 8;

type Fields = Readonly<Record<string, unknown>>;

/** A plain object, as JSON.parse makes them. Any other object (a Date) is written by its own rules and is never looked into. */
function isFields(value: unknown): value is Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The object's own value of `key`: never an inherited one (a step may be named `constructor` or `__proto__`). It is read, not taken
 * from the property's descriptor: core makes a checkpoint's steps when they are read.
 */
function valueOf(fields: Fields, key: string): unknown {
  return Object.hasOwn(fields, key) ? fields[key] : undefined;
}

/** Whether two JSON values have the same JSON text: the same values, and the same keys in the same order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let at = 0; at < a.length; at += 1) if (!sameJson(a[at], b[at])) return false;
    return true;
  }
  if (!isFields(a) || !isFields(b)) return false;
  const keys = Object.keys(a),
    others = Object.keys(b);
  if (keys.length !== others.length) return false;
  for (let at = 0; at < keys.length; at += 1) {
    const key = keys[at]!;
    if (key !== others[at] || !sameJson(valueOf(a, key), valueOf(b, key))) return false;
  }
  return true;
}

/**
 * `next`, with every part that is the same in `previous` taken from there: the same JSON text, and a run's checkpoints then hold
 * each step once in memory, not once for each checkpoint after it. Nothing may write to the result.
 */
export function sharingParts<Value>(previous: unknown, next: Value): Value {
  if (previous === next) return previous as Value;
  if (Array.isArray(previous) && Array.isArray(next)) {
    const items = next.map((item: unknown, at) =>
      at < previous.length ? sharingParts(previous[at], item) : item,
    );
    return (
      items.length === previous.length && items.every((item, at) => item === previous[at])
        ? previous
        : items
    ) as Value;
  }
  if (!isFields(previous) || !isFields(next)) return next;
  const keys = Object.keys(next);
  const entries = keys.map((key): [string, unknown] => [
    key,
    Object.hasOwn(previous, key)
      ? sharingParts(valueOf(previous, key), valueOf(next, key))
      : valueOf(next, key),
  ]);
  return (
    sameOrder(keys, Object.keys(previous)) &&
    entries.every(([key, value]) => value === valueOf(previous, key))
      ? previous
      : Object.fromEntries(entries)
  ) as Value;
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, at) => key === b[at]);
}

/** How `next` differs from `previous`; undefined when their JSON text is the same. */
export function differenceBetween(
  previous: unknown,
  next: unknown,
  depth = 0,
): JsonDifference | undefined {
  if (Array.isArray(previous) && Array.isArray(next)) {
    const shared = Math.min(previous.length, next.length);
    let kept = 0;
    while (kept < shared && sameJson(previous[kept], next[kept])) kept += 1;
    return kept === previous.length && kept === next.length
      ? undefined
      : { a: kept, t: next.slice(kept) as JsonValue[] };
  }
  if (!isFields(previous) || !isFields(next) || depth >= DEEPEST) {
    return sameJson(previous, next) ? undefined : { v: next as JsonValue };
  }
  const changed: [string, JsonDifference][] = [];
  const added: string[] = [];
  const keys = Object.keys(next);
  for (const key of keys) {
    if (!Object.hasOwn(previous, key)) {
      added.push(key);
      changed.push([key, { v: valueOf(next, key) as JsonValue }]);
      continue;
    }
    const difference = differenceBetween(valueOf(previous, key), valueOf(next, key), depth + 1);
    if (difference !== undefined) changed.push([key, difference]);
  }
  const removed = Object.keys(previous).filter((key) => !Object.hasOwn(next, key));
  const ordered = sameOrder(keys, [
    ...Object.keys(previous).filter((key) => Object.hasOwn(next, key)),
    ...added,
  ]);
  if (changed.length === 0 && removed.length === 0 && ordered) return undefined;
  return {
    // Object.fromEntries defines each key as the object's own, `__proto__` included.
    o: Object.fromEntries(changed),
    ...(removed.length === 0 ? {} : { r: removed }),
    ...(ordered ? {} : { k: keys }),
  };
}

/** The value `difference` makes of `previous`. Parts that did not change are the same objects, not copies: nothing may write to them. */
export function applyDifference(previous: unknown, difference: JsonDifference): unknown {
  if (Object.hasOwn(difference, "v")) return difference.v;
  if (difference.t !== undefined) {
    const kept = difference.a ?? 0;
    if (!Array.isArray(previous) || previous.length < kept)
      throw new Error("A stored checkpoint difference does not fit the checkpoint before it");
    return [...(previous.slice(0, kept) as unknown[]), ...difference.t];
  }
  if (difference.o === undefined || !isFields(previous))
    throw new Error("A stored checkpoint difference does not fit the checkpoint before it");
  const removed = new Set(difference.r ?? []);
  const changes = difference.o;
  const values = new Map<string, unknown>();
  for (const key of Object.keys(previous))
    if (!removed.has(key)) values.set(key, valueOf(previous, key));
  for (const key of Object.keys(changes))
    values.set(key, applyDifference(values.get(key), valueOf(changes, key) as JsonDifference));
  const order = difference.k ?? [...values.keys()];
  return Object.fromEntries(order.map((key) => [key, values.get(key)]));
}
