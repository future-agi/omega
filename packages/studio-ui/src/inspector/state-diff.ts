import type { StudioCheckpoint } from "@omega/studio-protocol/client";

type State = StudioCheckpoint["state"];
type Value = State[string];
export interface StateChange {
  readonly key: string;
  readonly kind: "Added" | "Removed" | "Changed";
  readonly before: Value | undefined;
  readonly after: Value | undefined;
}

/** Equality only: arrays use length and index; nested JSON stays one top-level diff row. */
function sameJson(before: Value | undefined, after: Value | undefined): boolean {
  if (before === after) return true;
  if (before === null || after === null || typeof before !== "object" || typeof after !== "object") return false;
  if (Array.isArray(before) || Array.isArray(after)) {
    return Array.isArray(before) && Array.isArray(after) && before.length === after.length
      && before.every((value, index) => sameJson(value, after[index]));
  }
  const keys = Object.keys(before);
  return keys.length === Object.keys(after).length && keys.every((key) => Object.hasOwn(after, key) && sameJson(before[key], after[key]));
}

/** Undefined means no baseline was saved, not an empty state or an unchanged state. */
export function diffState(before: State | undefined, after: State): readonly StateChange[] | undefined {
  if (before === undefined) return undefined;
  const changes: StateChange[] = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const had = Object.hasOwn(before, key), has = Object.hasOwn(after, key);
    const previous = had ? before[key] : undefined, next = has ? after[key] : undefined;
    if (had && has && sameJson(previous, next)) continue;
    changes.push({ key, kind: !had ? "Added" : !has ? "Removed" : "Changed", before: previous, after: next });
  }
  return changes;
}
