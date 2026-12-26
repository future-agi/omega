// The saved points of a LangGraph run: one concern, pure. The graph's own process keeps them. Studio's record of one names the steps
// that come next, not the step that was done; that one is told by the point before it. What the graph held comes with the history, beside
// the record (`native`).

import type { StudioCheckpoint, StudioCheckpointState } from "@omega/studio-protocol/client";
import { isRecord } from "../util/shared-guards.js";
import type { Where } from "./history-words.js";

const START = "__start__";
type SavedState = StudioCheckpointState["checkpoint"]["state"];
const own = (value: unknown, key: string): unknown =>
  isRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
const names = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** A point of the root graph as its own process saved it, which Studio's record says no finished step of. */
function isNative(checkpoint: unknown): boolean {
  const place = own(own(own(checkpoint, "state"), "bridge"), "sdkCheckpoint");
  return (
    own(place, "checkpointNs") === "" && names(own(checkpoint, "completedNodeIds")).length === 0
  );
}
export const isNativePoint = (item: StudioCheckpointState | undefined): boolean =>
  isNative(own(item, "checkpoint"));

/** The steps that were done by the point at `index` of a run's `checkpoints` (oldest first), where that point is native. */
export function nativeDoneBy(
  checkpoints: readonly StudioCheckpoint[],
  index: number,
): readonly string[] {
  if (!isNative(checkpoints[index])) return [];
  return [
    ...new Set(
      checkpoints
        .slice(0, index)
        .flatMap((point) => (isNative(point) ? names(point.nextNodeIds) : [])),
    ),
  ];
}

/** What a saved point holds: the graph's own values where its process gave them, else Studio's record. */
export function pointState(item: StudioCheckpointState | undefined): SavedState | undefined {
  const values = isNativePoint(item) ? own(own(item, "native"), "values") : undefined;
  const state = isRecord(values) ? values : own(own(item, "checkpoint"), "state");
  return isRecord(state) ? (state as SavedState) : undefined;
}

/** The point before the one at `index` of `items` (newest first), of the same run. */
function before(
  items: readonly StudioCheckpointState[],
  index: number,
): StudioCheckpointState | undefined {
  const runId = own(items[index], "runId");
  return items.slice(index + 1).find((item) => own(item, "runId") === runId && isNativePoint(item));
}
const next = (item: StudioCheckpointState | undefined) =>
  names(own(own(item, "checkpoint"), "nextNodeIds"));

/** Where a native point stands: after the steps that the point before it had next. The graph's own start has none before it. */
export function nativeWhere(
  items: readonly StudioCheckpointState[],
  index: number,
  at: Where,
): Where {
  return next(items[index]).includes(START)
    ? { ...at, superstep: -1 }
    : { ...at, completedNodeIds: next(before(items, index)) };
}

/** The last step of a run that ended at the point at `index`, where its points are native. */
export function nativeLastStep(
  items: readonly StudioCheckpointState[],
  index: number,
): string | undefined {
  const last = before(items, index);
  return last === undefined ? undefined : next(before(items, items.indexOf(last))).at(-1);
}

/** What the steps before a native point changed that reads in a few words, by key; nothing for the first point of a run. */
export function nativeChange(
  items: readonly StudioCheckpointState[],
  index: number,
): Record<string, unknown> {
  const older = before(items, index),
    now = own(own(items[index], "native"), "values"),
    was = own(own(older, "native"), "values");
  if (!isRecord(now) || !isRecord(was)) return {};
  return Object.fromEntries(
    Object.entries(now).filter(
      ([key, value]) => (value === null || typeof value !== "object") && own(was, key) !== value,
    ),
  );
}

/** The words for a step's id, where the graph's own start stands for the input. */
export const nativeName =
  (name: (id: string) => string) =>
  (id: string): string =>
    id === START ? "the input" : name(id);
