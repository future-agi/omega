/**
 * The contradiction list a stored guard block holds. One write can disagree with every earlier note of its scope, and a
 * full list in each record would make the store grow with the square of its writes. So a record keeps a few entries and
 * the true number. Internal to `@omega/memory`; the gate's own result (`contradictions`) is never cut.
 */
import type { JsonObject, JsonValue } from "../types.js";

/** The most contradiction entries one stored record holds. */
export const MAX_STORED_CONTRADICTIONS = 20;

/**
 * The `contradictions` of a stored guard block, at most {@link MAX_STORED_CONTRADICTIONS}: the newest ones, those matched
 * by a caller's key before those matched by words, in the order given. `contradictionCount` holds the true number and is
 * there only when it is larger than the list.
 *
 * @param list - Every entry, oldest first.
 * @param count - The true number, when `list` was already cut.
 */
export function storedContradictions(list: readonly JsonValue[], count = list.length): JsonObject {
  const byKey = (at: number): boolean => (list[at] as JsonObject | null)?.basis === "content-key";
  const places = [...list.keys()]; // by place, not by value: equal entries are entries of their own
  const kept = new Set(
    [...places.filter((at) => !byKey(at)), ...places.filter(byKey)].slice(
      -MAX_STORED_CONTRADICTIONS,
    ),
  );
  const contradictions = list.filter((_, at) => kept.has(at));
  return {
    contradictions,
    ...(count > contradictions.length ? { contradictionCount: count } : {}),
  };
}

/** How many contradictions a stored guard block stands for: its `contradictionCount`, or the length of its list. */
export function contradictionCountOf(block: JsonObject): number {
  const listed = Array.isArray(block.contradictions) ? block.contradictions.length : 0;
  const count = block.contradictionCount;
  return typeof count === "number" && Number.isSafeInteger(count) && count > listed
    ? count
    : listed;
}
