/**
 * How often something that comes with every step may write the saved chat. Each write takes the whole record, which grows
 * with the chat: written at every step, a message of thousands of steps would spend most of its time on that.
 */
import { ownField } from "../own-fields.js";

/** Up to here a write is not felt, and the next one follows at once. */
const QUICK_WRITE_MS = 50;
/** After a longer one the writes rest, so that they take a twentieth of the time. */
const REST_PER_WRITE = 20;
const LONGEST_REST_MS = 60_000;

export function restAfterWrite(tookMs: number): number {
  return tookMs <= QUICK_WRITE_MS ? 0 : Math.min(LONGEST_REST_MS, tookMs * REST_PER_WRITE);
}

/** Whether the chat was deleted after `since`, by another window too: what waited since then does not come back into it. */
export function isDeletedSince(
  record: { readonly metadata?: Record<string, unknown> | undefined },
  since: number,
): boolean {
  const at = ownField(record.metadata ?? {}, "deletedAt");
  return typeof at === "string" && since <= Date.parse(at);
}
