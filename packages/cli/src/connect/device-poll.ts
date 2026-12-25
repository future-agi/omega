/**
 * Asking a server whether a device code was approved. A question that got no answer (no connection, a timeout, HTTP
 * 408, 429 or a 5xx) says nothing about the code, so the sign-in goes on asking until the code expires.
 */

/** How long one question may take before it counts as unanswered. */
const DEVICE_POLL_TIMEOUT_MS = 30_000;

/** True for a status a server gives when it could not deal with the question. */
export function isNoAnswer(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** The answers of RFC 8628 to a device code question; they count whatever the HTTP status. */
export const DEVICE_POLL_CODES: ReadonlySet<string> = new Set([
  "authorization_pending",
  "deviceauth_authorization_pending",
  "slow_down",
  "expired_token",
  "access_denied",
]);

/** The answer to one question, or undefined when the connection was lost or took too long. A cancel through `cancel` is thrown. */
export async function askDeviceServer(
  ask: (signal: AbortSignal) => Promise<Response>,
  cancel?: AbortSignal,
): Promise<Response | undefined> {
  const limit = AbortSignal.timeout(DEVICE_POLL_TIMEOUT_MS);
  try {
    return await ask(cancel === undefined ? limit : AbortSignal.any([cancel, limit]));
  } catch (error) {
    if (cancel?.aborted !== true && (error instanceof TypeError || limit.aborted)) return undefined;
    throw error;
  }
}

/** The pause before the next question: twice as long after each unanswered one in a row, 30 seconds at most. */
export function devicePollPause(intervalMs: number, unanswered: number): number {
  return Math.max(intervalMs, Math.min(intervalMs * 2 ** unanswered, 30_000));
}
