/**
 * GatewayWebhookRegistry — the generic signed-webhook front door, generalized from the server's bespoke
 * one-path `/os/github/webhook` receiver into a `Map<platform, entry>` so a new messaging platform is a
 * pure data registration (secret + decode + optional outbound adapter), zero core edits. It is meant to be
 * mounted PRE-Bearer in the daemon (like github-webhook), because a provider signs the body with a shared
 * secret and never holds an Omega Bearer key.
 *
 * Per delivery: match platform → owner-gated secret present? → HMAC-verify the RAW body → decode → run the
 * turn through the injected {@link GatewayRunner} → deliver. Delivery is synchronous (the reply rides the
 * HTTP response, e.g. the echo adapter) when no outbound `adapter` is registered, else the webhook acks 202 at
 * once and the reply is chunked and pushed through `adapter.send` in the background (`ackFirst: false` holds the
 * request open until it is sent; at `maxInFlight` background turns a delivery is answered 503 instead). Every handled branch returns a buffered JSON
 * result: unknown platform 404, no secret 503, bad signature 401, a `decode` throw 400, and a brain failure
 * becomes the runner's error reply. It does NOT catch everything: errors thrown by the platform's `verify` or
 * `intercept`, by the runner's `authorize`/`gate`/`resolveAccount`/`sessionKey`, or by the final
 * `adapter.send` of the reply reject `handle()` — catch them in your HTTP handler (e.g. answer 500).
 */
import { GATEWAY_SIGNATURE_HEADER, GATEWAY_TIMESTAMP_HEADER, MAX_REPLAY_WINDOW_SEC, verifyHmacSignature, verifyTimestampedSignature } from "./signature.js";
import { chunkMessage } from "./chunk.js";
import { deliverStreaming } from "./delivery.js";
import { ECHO_PLATFORM } from "./adapters/echo.js";
import type { GatewayRunner } from "./runner.js";
import type { SendRetryOptions } from "./send-retry.js";
import type { MessageEvent, PlatformAdapter } from "./types.js";
import { SEND_RETRY_MAX_ATTEMPTS } from "./send-retry.js";
import { webhookDeliveryReplayKey, type WebhookDeadLetterQueue, type WebhookReplayGuard } from "./webhook-dlq.js";

export { chunkMessage };

/** Reads one request header by (case-insensitive) name — the auth inputs differ per platform. */
export type HeaderAccessor = (name: string) => string | undefined;

export { GATEWAY_SIGNATURE_HEADER };

/** One platform's webhook registration. */
export interface PlatformWebhookEntry {
  /** Platform id, matched against `GatewayWebhookRequest.platform`. */
  readonly platform: string;
  /** Owner-gated signing secret. Absent/empty → every delivery is `gateway_not_configured` (503). */
  readonly secret?: string;
  /**
   * Decode the RAW request body into a {@link MessageEvent}, or an array of them for a platform that
   * batches several messages into one delivery (WhatsApp); each runs its own turn, in order. Return
   * `undefined` or an empty array to IGNORE the delivery (a non-message provider update). THROW for a
   * genuinely malformed body (→ 400). Owns its own parsing so non-JSON providers are supported.
   */
  readonly decode: (rawBody: string) => MessageEvent | readonly MessageEvent[] | undefined;
  /**
   * Outbound transport. Present → the reply is delivered via `adapter.send` and the webhook acks 202
   * (async platforms like Telegram). Absent → the reply rides the HTTP response body (echo/sync webhooks).
   */
  readonly adapter?: PlatformAdapter;
  /**
   * With an `adapter`: answer `202 { ok: true, status: "accepted" }` as soon as the delivery is verified and
   * decoded, and run the turn and its delivery in the background. A provider retry of the same message is
   * de-duplicated by the runner, so the reply still goes out once. Background failures go to the registry's
   * `onDeliveryError`, and `settled()` waits for them. The host must keep the process alive until the turn ends
   * (serverless hosts may stop it once the response is sent). Set `false` to hold the request open for the whole
   * turn and its delivery, and answer with the outcome (`delivered`, `denied`, `send_failed`, `duplicate`). The platform has
   * been told 202, so a crash, deploy or serverless freeze before the turn ends LOSES the message: it is not retried and
   * there is no durable queue. Hosts that need platform retries set `false`, or put a durable queue in front. Without an
   * `adapter` the reply rides the response, so the turn always runs before the answer.
   *
   * @default true
   */
  readonly ackFirst?: boolean;
  /**
   * Authenticate a delivery. Default: HMAC-SHA256 over the raw body from the {@link GATEWAY_SIGNATURE_HEADER}
   * header. A platform whose auth differs (Telegram's secret-token header, Slack's timestamp+signature)
   * supplies its own — it receives the secret, the raw body, and a header accessor.
   */
  readonly verify?: (secret: string, rawBody: string, header: HeaderAccessor) => boolean;
  /**
   * Turn on the timestamped scheme for the default verifier: every request must carry
   * `x-omega-gateway-timestamp` (Unix seconds) and sign `<timestamp>.<body>`, and a timestamp more than this
   * many seconds from now, in EITHER direction (a future-dated stamp too), is refused (401), so a captured request
   * cannot be replayed after the window (inside it only the runner's message-id dedupe refuses a repeat, and a
   * body with no `messageId` is never refused as one). Sender and receiver clocks must agree within the window.
   * Must be 0 or a finite number up to 86400; anything else (NaN, negative, Infinity) throws at `register`. Senders build
   * the headers with `signTimestampedRequest`. Unset means 300 seconds for the `echo` platform and the body-only
   * scheme for every other platform; `0` keeps the body-only scheme (unsafe: a captured request can be replayed).
   * Ignored when `verify` is set.
   */
  readonly replayWindowSec?: number;
  /**
   * A short-circuit checked AFTER signature verification but BEFORE decode — for a platform's setup HANDSHAKE
   * that must return a direct response rather than run a turn (Slack's `url_verification` echoes back the
   * `challenge`). Return a {@link GatewayWebhookResult} to respond immediately, or `undefined` to proceed to
   * decode. Only reached for signed requests, so an unsigned handshake can never trigger it.
   */
  readonly intercept?: (rawBody: string, header: HeaderAccessor) => GatewayWebhookResult | undefined;
  /**
   * The GET verification handshake some platforms require to REGISTER the webhook (WhatsApp/Meta's
   * `?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…`, which must echo the challenge as plain text).
   * Receives a query-param accessor; return a result (often `{ status: 200, text: challenge }`) or undefined.
   */
  readonly verifyChallenge?: (query: HeaderAccessor) => GatewayWebhookResult | undefined;
}

/** A delivery off the wire: the daemon supplies these from the HTTP request. */
export interface GatewayWebhookRequest {
  /** The platform the request is for, usually taken from the URL path. */
  readonly platform: string;
  /** RAW body bytes as a string — must NOT be re-serialized (a signature is over these bytes). */
  readonly rawBody: string;
  /** Read a request header by name (case-insensitive). Each platform's verify reads the header(s) it needs. */
  readonly header: HeaderAccessor;
}

/** The replay window the echo platform gets unless its entry sets `replayWindowSec`. */
export const DEFAULT_ECHO_REPLAY_WINDOW_SEC = 300;

// The longest `replayWindowSec` an entry may set is declared beside the verifier, which enforces it too.
export { MAX_REPLAY_WINDOW_SEC };

/** How many background (`ackFirst`) turns may be in flight at once unless the registry sets `maxInFlight`. */
export const DEFAULT_MAX_IN_FLIGHT = 256;

/** The default verifier: HMAC-SHA256 over the raw body from the standard gateway signature header. */
function defaultVerify(secret: string, rawBody: string, header: HeaderAccessor): boolean {
  return verifyHmacSignature(secret, rawBody, header(GATEWAY_SIGNATURE_HEADER));
}

/** The buffered result the daemon writes back — JSON `body`, OR a plaintext `text` (a GET challenge echo). */
export interface GatewayWebhookResult {
  /** HTTP status to answer with. */
  readonly status: number;
  /** JSON body to answer with. */
  readonly body?: unknown;
  /** When present, the daemon responds with this as `text/plain` (e.g. WhatsApp's `hub.challenge` echo). */
  readonly text?: string;
}

/** Routes signed webhook deliveries to per-platform decoders and the gateway runner. */
export interface GatewayWebhookRegistry {
  /** Adds a platform, replacing any registration with the same id. */
  register(entry: PlatformWebhookEntry): void;
  /** Registered platform ids (for diagnostics). */
  platforms(): readonly string[];
  /** Whether a platform is registered AND has a provisioned secret. */
  configured(platform: string): boolean;
  /** Verifies, decodes and runs one delivery, and returns the HTTP result to send back. */
  handle(request: GatewayWebhookRequest): Promise<GatewayWebhookResult>;
  /** Handle a GET verification handshake (WhatsApp/Meta). Returns 404/400 when the platform has none. */
  handleChallenge(request: { platform: string; query: HeaderAccessor }): GatewayWebhookResult;
  /** Resolves when every background (`ackFirst`) delivery started so far has finished. Never rejects. */
  settled(): Promise<void>;
}

/** Options for `createGatewayWebhookRegistry`. */
export interface GatewayWebhookRegistryOptions {
  /** The runner every platform's messages go through. */
  readonly runner: GatewayRunner;
  /**
   * Receives a background (`ackFirst`) delivery that threw or that the platform refused (`send_failed`),
   * since no HTTP response is left to carry it. Default: one `console.error` line with the platform and the error
   * message (never the message text), so a dropped message is never silent. A throw from it is ignored.
   */
  readonly onDeliveryError?: (error: unknown, context: { readonly platform: string; readonly event: MessageEvent }) => void;
  /**
   * The most background (`ackFirst`) deliveries in flight at once. At the cap a new adapter delivery is answered
   * `503 { ok: false, reason: "overloaded" }` and starts no turn, so the platform retries it later. Without this
   * the early 202 would remove the open request that used to limit concurrency. A whole batch counts as one.
   * Must be a positive integer. Default {@link DEFAULT_MAX_IN_FLIGHT}.
   */
  readonly maxInFlight?: number;
  /** Clock for `replayWindowSec`, in epoch milliseconds (default `Date.now`). */
  readonly now?: () => number;
  /** How a background (`ackFirst`) send that fails is tried again. Default: three attempts in all. */
  readonly retry?: SendRetryOptions;
  /** Optional Dead-Letter Queue capturing background (`ackFirst`) deliveries that fail after retries. */
  readonly dlq?: WebhookDeadLetterQueue;
  /** Optional ingress replay guard refusing duplicate signed deliveries before decode/background launch. */
  readonly replayGuard?: WebhookReplayGuard;
  /** Optional request header carrying an explicit provider delivery id for `replayGuard` (default `x-omega-delivery-id`). */
  readonly deliveryIdHeader?: string;
}

/**
 * Creates the webhook registry. Register each platform with its secret and decoder, then pass every
 * delivery to `handle`.
 *
 * @param options - The runner.
 * @returns The registry.
 *
 * @remarks Security: a platform with no secret answers 503 and never runs a turn. The default verifier
 * checks an HMAC-SHA256 of the raw body (`x-omega-gateway-signature`) in constant time, with no
 * timestamp, so a captured delivery can be replayed; the runner's in-memory dedupe on the message id is
 * the only guard. The `echo` platform requires the timestamped scheme (300 s window) unless its entry sets
 * `replayWindowSec: 0`; set `replayWindowSec` on any other entry to require it there too. Pass the raw
 * request body: a re-serialized body fails verification.
 */
export function createGatewayWebhookRegistry(options: GatewayWebhookRegistryOptions): GatewayWebhookRegistry {
  const entries = new Map<string, PlatformWebhookEntry>();
  const runner = options.runner;
  const inFlight = new Set<Promise<void>>();
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1) {
    throw new TypeError("maxInFlight must be a positive integer");
  }
  const overloaded = (): GatewayWebhookResult => ({ status: 503, body: { ok: false, reason: "overloaded" } });
  /** Another process is answering this message. A 200 would end the platform's retries, also when that process has crashed. */
  const running = (): GatewayWebhookResult => ({ status: 503, body: { ok: false, reason: "running" } });
  /** For a request held open: a crash before the answer makes the platform send the message again, so it is not on record as answered before that. */
  const held: GatewayRunner = runner.finish === undefined ? runner : { handle: (event, opts) => runner.handle(event, { ...opts, confirms: true }) };
  const reportError = (error: unknown, platform: string, event: MessageEvent): void => {
    try {
      if (options.onDeliveryError !== undefined) {
        options.onDeliveryError(error, { platform, event });
      } else {
        // Never the message text: only where it failed and why.
        console.error(`[omega-gateway] ${platform}: background delivery failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } catch { /* telemetry must not throw */ }
  };

  const hasSecret = (entry: PlatformWebhookEntry | undefined): entry is PlatformWebhookEntry & { secret: string } =>
    entry !== undefined && typeof entry.secret === "string" && entry.secret.length > 0;

  /** Runs and delivers decoded messages out-of-band, one after another (a batch keeps its order); `settled()` waits for it. */
  const background = (entry: { readonly platform: string }, adapter: PlatformAdapter, events: readonly MessageEvent[]): void => {
    const job: Promise<void> = (async () => {
      for (const event of events) {
        try {
          const result = await deliverStreaming({
            adapter,
            runner,
            event,
            ...(options.retry !== undefined ? { retry: options.retry } : {})
          });
          if (result.delivered === false) {
            const err = new Error(result.deliveryError ?? "send_failed");
            options.dlq?.enqueue({
              platform: entry.platform,
              event,
              attempts: options.retry?.maxAttempts ?? SEND_RETRY_MAX_ATTEMPTS,
              error: err
            });
            reportError(err, entry.platform, event);
          }
        } catch (error) {
          options.dlq?.enqueue({
            platform: entry.platform,
            event,
            attempts: options.retry?.maxAttempts ?? 1,
            error
          });
          reportError(error, entry.platform, event);
        }
      }
    })().finally(() => { inFlight.delete(job); });
    inFlight.add(job);
  };

  /**
   * Runs one decoded message. Async platform: run + deliver out-of-band through the adapter (streaming via
   * in-place edits when the adapter supports it), ack 202. Sync/echo (no adapter): return the reply in the body.
   */
  const handleEvent = async (
    entry: { readonly adapter?: PlatformAdapter | undefined; readonly ackFirst?: boolean | undefined; readonly platform: string },
    event: MessageEvent
  ): Promise<GatewayWebhookResult> => {
    const adapter = entry.adapter;
    // Async platform: run + deliver out-of-band through the adapter (streaming via in-place edits when the
    // adapter supports it), ack 202. Sync/echo (no adapter): run and return the reply in the body.
    if (adapter !== undefined && entry.ackFirst !== false) {
      if (inFlight.size >= maxInFlight) { return overloaded(); }
      background(entry, adapter, [event]);
      return { status: 202, body: { ok: true, status: "accepted" } };
    }
    if (adapter !== undefined) {
      const result = await deliverStreaming({ adapter, runner: held, event }).then((delivery) => {
        runner.finish?.(event, delivery.delivered === false ? delivery.deliveryError : undefined);
        return delivery;
      }, (error: unknown) => {
        runner.finish?.(event, error instanceof Error ? error.message : String(error));
        throw error;
      });
      if (result.running === true) { return running(); }
      if (result.status === "duplicate") {
        return { status: 200, body: { ok: true, status: "duplicate", sessionKey: result.sessionKey } };
      }
      // A denied sender reports `denied` (as the sync branch does), not `delivered`. A reply the platform
      // refused reports `send_failed` with its error; the status stays 202 so the platform does not retry
      // (a retry would only be de-duplicated).
      if (result.delivered === false) {
        return { status: 202, body: { ok: false, status: "send_failed", sessionKey: result.sessionKey, ...(result.deliveryError !== undefined ? { error: result.deliveryError } : {}) } };
      }
      const status = result.status === "denied" ? "denied" : "delivered";
      return { status: 202, body: { ok: result.status !== "denied", status, sessionKey: result.sessionKey } };
    }

    const result = await held.handle(event).finally(() => runner.finish?.(event));
    if (result.running === true) { return running(); }
    if (result.status === "duplicate") {
      return { status: 200, body: { ok: true, status: "duplicate", sessionKey: result.sessionKey } };
    }
    // Denied WITHOUT a reply is silent; a deny/challenge WITH a reply is returned to the caller.
    if (result.status === "denied" && result.reply === undefined) {
      return { status: 200, body: { ok: false, status: "denied", sessionKey: result.sessionKey } };
    }
    return { status: 200, body: { ok: result.status !== "denied", status: result.status, sessionKey: result.sessionKey, reply: result.reply ?? "" } };
  };

  /** Decodes a verified delivery and runs, or starts, its messages. */
  const accept = async (entry: PlatformWebhookEntry, rawBody: string): Promise<GatewayWebhookResult> => {
    let decoded: MessageEvent | readonly MessageEvent[] | undefined;
    try {
      decoded = entry.decode(rawBody);
    } catch {
      return { status: 400, body: { ok: false, reason: "invalid_body" } };
    }
    const events: readonly MessageEvent[] = decoded === undefined ? [] : isEventList(decoded) ? decoded : [decoded];
    if (events.length === 0) {
      return { status: 200, body: { ok: true, ignored: true } };
    }
    if (events.length === 1) {
      return handleEvent(entry, events[0]!);
    }
    // A batch (WhatsApp): one turn per message, in order. Acknowledged early, the whole batch runs in one background job.
    if (entry.adapter !== undefined && entry.ackFirst !== false) {
      if (inFlight.size >= maxInFlight) { return overloaded(); }
      background(entry, entry.adapter, events);
      return { status: 202, body: { ok: true, messages: events.map(() => ({ ok: true, status: "accepted" })) } };
    }
    // Held open: the body lists each message's outcome.
    const results: GatewayWebhookResult[] = [];
    for (const event of events) {
      results.push(await handleEvent(entry, event));
    }
    const bodies = results.map((result) => result.body as { readonly ok?: boolean });
    return {
      status: results.find((result) => result.status === 503)?.status ?? (entry.adapter !== undefined ? 202 : 200),
      body: { ok: bodies.every((body) => body.ok !== false), messages: bodies }
    };
  };

  return {
    register(entry: PlatformWebhookEntry): void {
      const window = entry.replayWindowSec;
      if (isUnusableWindow(window)) {
        throw new TypeError(`replayWindowSec must be 0 or a finite number of seconds up to ${MAX_REPLAY_WINDOW_SEC}`);
      }
      entries.set(entry.platform, entry);
    },
    platforms(): readonly string[] {
      return [...entries.keys()];
    },
    configured(platform: string): boolean {
      return hasSecret(entries.get(platform));
    },
    async handle(request: GatewayWebhookRequest): Promise<GatewayWebhookResult> {
      const entry = entries.get(request.platform);
      if (entry === undefined) {
        return { status: 404, body: { ok: false, reason: "unknown_platform", platform: request.platform } };
      }
      // Owner-gated: no secret → the honest not-configured state (never accept an unsigned body).
      if (!hasSecret(entry)) {
        return { status: 503, body: { ok: false, reason: "gateway_not_configured", platform: request.platform } };
      }
      // The echo scheme is timestamped by default (300 s); 0 opts any entry out of the replay window.
      const replayWindow = entry.replayWindowSec ?? (entry.platform === ECHO_PLATFORM ? DEFAULT_ECHO_REPLAY_WINDOW_SEC : undefined);
      const verify = entry.verify ?? (replayWindow !== undefined && replayWindow > 0
        ? (secret: string, rawBody: string, header: HeaderAccessor) =>
            verifyTimestampedSignature(secret, rawBody, header, { toleranceSec: replayWindow, ...(options.now !== undefined ? { now: options.now } : {}) })
        : defaultVerify);
      if (isUnusableWindow(replayWindow) || !verify(entry.secret, request.rawBody, request.header)) { // a window changed after register fails closed
        return { status: 401, body: { ok: false, reason: "invalid_signature" } };
      }

      // Setup handshake (e.g. Slack url_verification): respond directly, before decoding a message.
      if (entry.intercept !== undefined) {
        const intercepted = entry.intercept(request.rawBody, request.header);
        if (intercepted !== undefined) {
          return intercepted;
        }
      }

      // Optional ingress replay guard: rejects replayed signed deliveries before decode/ack-first dispatch.
      if (options.replayGuard !== undefined) {
        const deliveryHeader = options.deliveryIdHeader ?? "x-omega-delivery-id";
        const replayKey = webhookDeliveryReplayKey({
          platform: entry.platform,
          rawBody: request.rawBody,
          deliveryId: request.header(deliveryHeader),
          timestamp: request.header(GATEWAY_TIMESTAMP_HEADER)
        });
        const ttlMs = replayWindow !== undefined && replayWindow > 0 ? (replayWindow + 1) * 1_000 : undefined;
        if (!options.replayGuard.checkAndRecord(replayKey, ttlMs)) {
          return { status: 200, body: { ok: true, status: "duplicate", replayed: true } };
        }
        let accepted = false;
        try {
          const result = await accept(entry, request.rawBody);
          accepted = result.status < 400;
          return result;
        } finally {
          if (!accepted) { options.replayGuard.forget?.(replayKey); } // the platform tries again
        }
      }
      return accept(entry, request.rawBody);
    },
    handleChallenge(request: { platform: string; query: HeaderAccessor }): GatewayWebhookResult {
      const entry = entries.get(request.platform);
      if (entry === undefined) {
        return { status: 404, body: { ok: false, reason: "unknown_platform", platform: request.platform } };
      }
      if (entry.verifyChallenge === undefined) {
        return { status: 400, body: { ok: false, reason: "no_challenge_for_platform" } };
      }
      return entry.verifyChallenge(request.query) ?? { status: 403, body: { ok: false, reason: "challenge_failed" } };
    },
    async settled(): Promise<void> {
      while (inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    }
  };
}

function isEventList(decoded: MessageEvent | readonly MessageEvent[]): decoded is readonly MessageEvent[] {
  return Array.isArray(decoded);
}

/** A set `replayWindowSec` that is not 0 or a finite number of seconds up to {@link MAX_REPLAY_WINDOW_SEC}. */
function isUnusableWindow(window: unknown): boolean {
  return window !== undefined && (typeof window !== "number" || !Number.isFinite(window) || window < 0 || window > MAX_REPLAY_WINDOW_SEC);
}
