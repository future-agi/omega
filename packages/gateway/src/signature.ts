/**
 * Generic signed-webhook verification — generalized from the server's `verifyGitHubSignature`
 * (os-daemon/github-webhook.ts) so EVERY platform webhook reuses one hardened primitive instead of a
 * bespoke copy. HMAC-SHA256 over the RAW request bytes, compared in constant time. Fail-closed: an empty
 * secret, a missing header, a malformed header, or any mismatch is `false` and never throws — an
 * unconfigured deployment can never be tricked into accepting an unsigned body.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

/** The default HMAC signature header the echo/generic-HMAC platforms verify. */
export const GATEWAY_SIGNATURE_HEADER = "x-omega-gateway-signature";

/**
 * The timestamp header of the timestamped scheme: Unix seconds, signed together with the body as
 * `<timestamp>.<body>` (see {@link signTimestampedRequest}).
 */
export const GATEWAY_TIMESTAMP_HEADER = "x-omega-gateway-timestamp";

/** Default replay window of the timestamped scheme, in seconds. */
export const GATEWAY_REPLAY_WINDOW_SEC = 300;

/**
 * Hex HMAC-SHA256 of the raw body under the secret (the value a provider is expected to send).
 *
 * @param secret - The shared secret.
 * @param rawBody - The raw request body.
 * @returns The HMAC-SHA256 as lowercase hex.
 */
export function hmacSha256Hex(secret: string, rawBody: string | Uint8Array): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

/**
 * Constant-time verify a hex HMAC-SHA256 signature over the raw body. `signatureHeader` may carry an
 * optional algorithm prefix (`sha256=<hex>`, as GitHub/Telegram/Slack-style headers do) or be bare hex.
 * Returns `false` for an empty secret, a missing/malformed header, or any mismatch (never throws).
 *
 * @param secret - The shared secret. Empty always fails.
 * @param rawBody - The raw request body.
 * @param signatureHeader - The header value, `sha256=<hex>` or bare hex.
 * @returns Whether the signature matches.
 *
 * @remarks Security: this checks integrity only. It carries no timestamp, so it does not stop a replay
 * of a captured request.
 */
export function verifyHmacSignature(secret: string, rawBody: string | Uint8Array, signatureHeader: string | undefined): boolean {
  if (secret.length === 0 || signatureHeader === undefined) {
    return false;
  }
  const prefix = "sha256=";
  const provided = (signatureHeader.startsWith(prefix) ? signatureHeader.slice(prefix.length) : signatureHeader).trim();
  if (provided.length === 0) {
    return false;
  }
  const expected = hmacSha256Hex(secret, rawBody);
  // Equal-length hex compared in constant time; unequal length is a definite mismatch (and would throw).
  if (provided.length !== expected.length) {
    return false;
  }
  try {
    return timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"));
  } catch {
    return false;
  }
}

/**
 * Produce the `sha256=<hex>` signature header a well-behaved client (or a test) would send.
 *
 * @param secret - The shared secret.
 * @param rawBody - The body to sign.
 * @returns The header value, `sha256=<hex>`.
 */
export function signHmacHeader(secret: string, rawBody: string): string {
  return `sha256=${hmacSha256Hex(secret, rawBody)}`;
}

/**
 * Constant-time compare a shared SECRET TOKEN against a provided header value — the auth model some
 * platforms use instead of an HMAC-over-body (Telegram echoes the `setWebhook` secret_token in the
 * `X-Telegram-Bot-Api-Secret-Token` header). Fail-closed on an empty secret or a missing/length-mismatched
 * value; constant-time so a mismatch leaks no timing.
 *
 * @param secret - The expected token. Empty always fails.
 * @param provided - The header value.
 * @returns Whether they are equal.
 */
export function verifySecretToken(secret: string, provided: string | undefined): boolean {
  if (secret.length === 0 || provided === undefined) {
    return false;
  }
  const a = Buffer.from(secret, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * The headers a sender of the timestamped scheme attaches: the Unix-seconds timestamp, and the
 * `sha256=<hex>` HMAC of `<timestamp>.<body>`.
 *
 * @param secret - The shared secret.
 * @param rawBody - The exact body that will be sent.
 * @param now - The send time in epoch milliseconds (default `Date.now()`).
 * @returns The two header values, keyed by header name.
 */
export function signTimestampedRequest(secret: string, rawBody: string, now: number = Date.now()): Record<string, string> {
  const stamp = String(Math.floor(now / 1000));
  return {
    [GATEWAY_TIMESTAMP_HEADER]: stamp,
    [GATEWAY_SIGNATURE_HEADER]: signHmacHeader(secret, `${stamp}.${rawBody}`)
  };
}

/** Options for `verifyTimestampedSignature`. */
export interface TimestampedVerifyOptions {
  /** How far the timestamp may be from now, either way, in seconds, at most {@link MAX_REPLAY_WINDOW_SEC}. Default {@link GATEWAY_REPLAY_WINDOW_SEC}. */
  readonly toleranceSec?: number;
  /** Clock in epoch milliseconds (default `Date.now`). */
  readonly now?: () => number;
}

/**
 * Verify the timestamped scheme: the timestamp header must be whole Unix seconds within the window of now,
 * and the signature header must be the HMAC of `<timestamp>.<body>`. A body-only signature, a missing or
 * malformed timestamp, a stale or future timestamp, or any mismatch is `false` (never throws).
 *
 * @param secret - The shared secret. Empty always fails.
 * @param rawBody - The raw request body.
 * @param header - Reads a request header by name.
 * @param options - The window and clock.
 * @returns Whether the request is signed and fresh.
 *
 * @remarks Security: a captured request can be replayed only inside the window; pair it with the runner's
 * message-id dedupe to refuse a replay inside the window too.
 */
export function verifyTimestampedSignature(
  secret: string,
  rawBody: string,
  header: (name: string) => string | undefined,
  options: TimestampedVerifyOptions = {}
): boolean {
  const stamp = header(GATEWAY_TIMESTAMP_HEADER)?.trim() ?? "";
  if (!/^\d{1,12}$/.test(stamp)) {
    return false;
  }
  const requested = options.toleranceSec ?? GATEWAY_REPLAY_WINDOW_SEC;
  if (!Number.isFinite(requested) || requested > MAX_REPLAY_WINDOW_SEC) {
    return false; // NaN, Infinity or a huge window would accept (or compare false against) every timestamp
  }
  const tolerance = Math.max(1, requested);
  const nowSec = (options.now ?? Date.now)() / 1000;
  if (Math.abs(nowSec - Number(stamp)) > tolerance) {
    return false;
  }
  return verifyHmacSignature(secret, `${stamp}.${rawBody}`, header(GATEWAY_SIGNATURE_HEADER));
}

/** The longest replay window the timestamped scheme accepts, in seconds (one day): `toleranceSec` and an entry's `replayWindowSec`. */
export const MAX_REPLAY_WINDOW_SEC = 86400;
