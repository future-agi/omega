// Shared by the outbound adapters: how a failed send is classified for the retry in ../send-retry.ts.

/** Whether an HTTP status is worth sending again: a throttle (429) or a server error (5xx). */
export const transientStatus = (status: number): boolean => status === 429 || (status >= 500 && status <= 599);

/** A `Retry-After` header (delay in seconds, or an HTTP date) in milliseconds; undefined when absent or unreadable. */
export function retryAfterMs(headers: Headers, now: number = Date.now()): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Telegram's `parameters.retry_after` (seconds) in milliseconds. */
export function telegramRetryAfterMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : undefined;
}
