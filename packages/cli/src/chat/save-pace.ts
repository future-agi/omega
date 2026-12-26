/**
 * How often something that comes with every step may write the saved chat. Each write takes the whole record, which grows
 * with the chat: written at every step, a message of thousands of steps would spend most of its time on that.
 */
/** Up to here a write is not felt, and the next one follows at once. */
const QUICK_WRITE_MS = 50;
/** After a longer one the writes rest, so that they take a twentieth of the time. */
const REST_PER_WRITE = 20;
const LONGEST_REST_MS = 60_000;

export function restAfterWrite(tookMs: number): number {
  return tookMs <= QUICK_WRITE_MS ? 0 : Math.min(LONGEST_REST_MS, tookMs * REST_PER_WRITE);
}
