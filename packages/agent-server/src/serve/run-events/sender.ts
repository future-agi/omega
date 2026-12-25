// Direct mode reuses this queue, signs its distinct stored protocol and acknowledges any 2xx;
// the central authentication and acknowledgement semantics described below remain unchanged.
// The run events sender: one concern, delivering the store's queued run notices to the run events address, at least
// once. Each try posts the notice's stored bytes unchanged, with the run events credential and the notice id as
// Idempotency-Key, so the route can drop a repeat. Only 202 is an acknowledgement (`sent`). 400, 409 and 413 are
// final (`rejected`). Anything else (another status, a timeout, a refused connection) is tried again with the same
// bytes: 1 s, doubling to 5 minutes, each varied by up to 20 %, or after the answer's Retry-After (at most 15 minutes)
// on 429 and 503. A notice not sent within 72 hours of its attempt's end is `expired`; beyond 50,000 pending notices
// the oldest are `expired` too. Settled notices are purged after 7 days. Up to 4 tries are in flight, oldest notice
// first. Servers that share a Postgres run store share the queue: each takes a notice for the time of one try before it
// sends it, so one notice is not sent by two, and one whose server went away is sent by another. Log lines carry a notice id, a status and a code, never a body, a webhook or the credential.

import { createHash, createHmac } from "node:crypto";
import { STUDIO_SERVER_VERSION, type StudioDevStore, type StudioRunNotices, type StudioRunNoticeRow } from "@omega/studio";
import type { ServeRunEventsCredential } from "./config.js";

const IN_FLIGHT = 4;
const REQUEST_TIMEOUT_MS = 10_000;
/** How long a taken notice is one sender's: a whole try, and the time to record how it ended. */
const TAKEN_MS = REQUEST_TIMEOUT_MS + 20_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 5 * 60_000;
const MAX_RETRY_AFTER_MS = 15 * 60_000;
const EXPIRE_AFTER_MS = 72 * 60 * 60_000;
const PURGE_AFTER_MS = 7 * 24 * 60 * 60_000;
const MAX_PENDING = 50_000;
const POLL_MS = 500;
const HOUSEKEEPING_MS = 60_000;
const ANSWER_LIMIT = 4_096;
const CODE = /^[a-z_]{1,64}$/;
const FINAL_STATUSES = new Set([400, 409, 413]);

/** The User-Agent of every try. */
export const RUN_EVENTS_USER_AGENT = `omega-server/${STUDIO_SERVER_VERSION} run-events/1`;

type Maybe<T> = T | Promise<T>;

/**
 * The notice queue the sender drains: StudioRunNotices (SQLite, synchronous) or the Postgres store's async notices
 * (`serveRunEventsNotices`). Every call is awaited, so either answers.
 */
export interface ServeRunEventsNotices {
  due(now: string, limit: number): Maybe<StudioRunNoticeRow[]>;
  /** On a queue that other servers read too: due notices that nobody else is given before `until`. */
  take?(now: string, until: string, limit: number): Maybe<StudioRunNoticeRow[]>;
  pendingCount(): Maybe<number>;
  sent(noticeId: string, at: string, accepted: { readonly eventId: string | null; readonly webhookStatus: string | null }, status?: number): Maybe<void>;
  rejected(noticeId: string, at: string, status: number, code: string): Maybe<void>;
  retryLater(noticeId: string, nextTryAt: string, status: number | null, code: string): Maybe<void>;
  expire(createdBefore: string, at: string): Maybe<number>;
  capPending(max: number, at: string): Maybe<number>;
  purge(settledBefore: string): Maybe<number>;
  /** A configuration check (no stored data). */
  allowsWebhook(value: string | null, origins?: readonly string[]): boolean;
  /** The environment the queue was opened with (part of a claim's configuration signature). */
  readonly environment?: StudioRunNotices["environment"];
  /**
   * Revision ownership of a notice: the local SQLite queue only. A run store URL refuses managed revisions, so the
   * Postgres queue has no claim; with ownership configured and no claim the sender tries nothing (fail closed).
   */
  readonly claim?: StudioRunNotices["claim"];
  readonly settleOwned?: StudioRunNotices["settleOwned"];
}

/** The notice queue the sender drains for this store: Postgres' with a run store URL, the local SQLite queue otherwise. */
export function serveRunEventsNotices(devStore: StudioDevStore): ServeRunEventsNotices {
  if (!devStore.runStoreExternal) return devStore.notices;
  const queue: StudioDevStore["records"]["notices"] = devStore.records.notices;
  return {
    due: (now, limit) => queue.due(now, limit), pendingCount: () => queue.pendingCount(),
    ...(queue.take === undefined ? {} : { take: (now, until, limit) => queue.take!(now, until, limit) }),
    sent: (id, at, accepted, status) => queue.sent(id, at, accepted, status), rejected: (id, at, status, code) => queue.rejected(id, at, status, code),
    retryLater: (id, next, status, code) => queue.retryLater(id, next, status, code),
    expire: (before, at) => queue.expire(before, at), capPending: (max, at) => queue.capPending(max, at), purge: (before) => queue.purge(before),
    allowsWebhook: (value, origins) => devStore.notices.allowsWebhook(value, origins),
    environment: devStore.notices.environment
  };
}

export interface ServeRunEventsSenderOptions {
  readonly notices: ServeRunEventsNotices;
  readonly credential: ServeRunEventsCredential;
  /** The retry schedule (tests shorten it). */
  readonly retry?: { readonly firstMs?: number; readonly maxMs?: number };
  /** How often the queue is read for due notices. */
  readonly pollMs?: number;
  /** Where log lines go (default: standard error). */
  readonly log?: (line: string) => void;
  /**
   * Only with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off): this runtime claims each notice durably before trying it (one generation at a
   * time) and settles the drain obligations of notices that ended. Absent, notices are delivered as before.
   */
  readonly ownership?: { readonly runtime: { readonly deploymentId: string; readonly revision: number; readonly runtimeId: string; readonly incarnation: string } };
}

export class ServeRunEventsSender {
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly inFlight = new Map<string, Promise<void>>();
  private lastHousekeeping = 0;
  private pumping: Promise<void> = Promise.resolve();
  private ticking: Promise<void> = Promise.resolve();
  private readonly controllers = new Set<AbortController>();

  constructor(private readonly options: ServeRunEventsSenderOptions) {}

  /** Starts sending: due notices now, then whatever becomes due. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.tick();
  }

  /**
   * Sends what is due, again and again, until nothing is pending or `ms` has passed, still honouring each notice's
   * next try. Returns how many notices are still pending.
   */
  async flush(ms: number): Promise<number> {
    const deadline = Date.now() + ms;
    for (;;) {
      await this.housekeeping(true);
      await this.pump(deadline);
      if (this.inFlight.size > 0) await Promise.race([...this.inFlight.values(), sleep(Math.max(0, deadline - Date.now()))]);
      else await sleep(Math.min(this.options.pollMs ?? POLL_MS, Math.max(0, deadline - Date.now())));
      if ((await this.options.notices.pendingCount()) === 0 && this.inFlight.size === 0) return 0;
      if (Date.now() >= deadline) {
        for (const controller of this.controllers) controller.abort();
        await Promise.allSettled([...this.inFlight.values()]);
        return await this.options.notices.pendingCount();
      }
    }
  }

  /** Stops sending; a try in flight is given up (the notice stays pending) and awaited. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    for (const controller of this.controllers) controller.abort();
    await this.ticking;
    await Promise.allSettled([...this.inFlight.values()]);
  }

  private tick(): void {
    this.timer = undefined;
    if (!this.running) return;
    this.ticking = (async () => {
      try {
        await this.housekeeping(false);
        await this.pump(undefined);
      } catch (error) {
        this.log(`omega serve: run events could not read the notice queue (${error instanceof Error ? error.name : "error"}); trying again.`);
      }
      if (!this.running) return;
      this.timer = setTimeout(() => this.tick(), this.options.pollMs ?? POLL_MS);
      this.timer.unref?.();
    })();
  }

  /** Starts tries for due notices, oldest first, up to the in-flight limit. One pump at a time: the queue read is awaited. */
  private pump(deadline: number | undefined): Promise<void> {
    const next = this.pumping.then(() => this.pumpOnce(deadline));
    this.pumping = next.catch(() => undefined);
    return next;
  }

  private async pumpOnce(deadline: number | undefined): Promise<void> {
    const free = IN_FLIGHT - this.inFlight.size;
    if (free <= 0) return;
    const { notices, ownership } = this.options;
    const now = Date.now();
    const due = notices.take !== undefined && ownership === undefined
      ? await notices.take(new Date(now).toISOString(), new Date(now + TAKEN_MS).toISOString(), free)
      : (await notices.due(new Date(now).toISOString(), IN_FLIGHT + this.inFlight.size))
        .filter((row) => !this.inFlight.has(row.noticeId) && this.claimed(row.noticeId)).slice(0, free);
    for (const row of due) {
      const attempt = this.send(row, deadline).finally(() => {
        this.inFlight.delete(row.noticeId);
        if (this.running && deadline === undefined) {
          this.pump(undefined).catch((error: unknown) => {
            this.log(`omega serve: run events could not read the notice queue (${error instanceof Error ? error.name : "error"}); trying again.`);
          });
        }
      });
      this.inFlight.set(row.noticeId, attempt);
    }
  }

  private async send(row: StudioRunNoticeRow, deadline: number | undefined): Promise<void> {
    try { await this.deliver(row, deadline); }
    catch (error) {
      this.log(`omega serve: run events could not process notice ${row.noticeId} (${error instanceof Error ? error.name : "error"}).`);
    }
    this.settleOwned();
  }

  private refused = false;
  /** True when this runtime may try the notice: no ownership is configured, or the durable claim is ours. A refusal is logged once, value-free. */
  private claimed(noticeId: string): boolean {
    const ownership = this.options.ownership;
    if (ownership === undefined) return true;
    const { url, directOrigins } = this.options.credential;
    const signature = createHash("sha256").update(JSON.stringify([directOrigins === undefined ? "central" : "direct", this.options.notices.environment, [...(directOrigins ?? [])].sort(), url])).digest("hex");
    const claim = this.options.notices.claim;
    if (claim === undefined) {
      if (!this.refused) this.log("omega serve: run events will not claim notices (this run store has no notice ownership)");
      this.refused = true;
      return false;
    }
    try { return claim.call(this.options.notices, ownership.runtime, noticeId, signature); }
    catch (error) {
      if (!this.refused) this.log(`omega serve: run events will not claim notices (${error instanceof Error && error.message.startsWith("Notice configuration") ? "notice configuration differs from the running generation" : "no live claim"}).`);
      this.refused = true;
      return false;
    }
  }

  private settleOwned(): void {
    const ownership = this.options.ownership;
    if (ownership === undefined) return;
    try { this.options.notices.settleOwned?.(ownership.runtime); } catch { /* the next try settles it */ }
  }

  private async deliver(row: StudioRunNoticeRow, deadline: number | undefined): Promise<void> {
    const { keyId, secret, directOrigins } = this.options.credential;
    let url = this.options.credential.url;
    const direct = directOrigins !== undefined;
    const payload = parseJson(row.body) as { protocol?: string; run?: { webhook?: unknown } } | undefined;
    if (payload?.protocol !== (direct ? "omega-run-callback/v1" : "omega-deploy-run-event/v1")) {
      await this.options.notices.retryLater(row.noticeId, new Date(Date.now() + MAX_RETRY_MS).toISOString(), null, "delivery_mode_mismatch");
      return;
    }
    if (direct) {
      const destination = payload?.run?.webhook;
      if (typeof destination !== "string" || !this.options.notices.allowsWebhook(destination, directOrigins)) {
        await this.options.notices.rejected(row.noticeId, new Date().toISOString(), 400, "callback_destination_refused");
        return;
      }
      url = destination;
    }
    // An empty direct secret (omega dev) sends no signature; serve can never have one.
    const auth: Record<string, string> = direct ? (secret === "" ? {} : { "x-omega-signature": `sha256=${createHmac("sha256", secret).update(row.body, "utf8").digest("hex")}` })
      : { "x-api-key": keyId, "x-secret-key": secret };
    const controller = new AbortController();
    this.controllers.add(controller);
    const timeout = Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline === undefined ? REQUEST_TIMEOUT_MS : deadline - Date.now()));
    const timer = setTimeout(() => controller.abort(), timeout);
    let status: number | null = null;
    let answer = "";
    let retryAfter: string | null = null;
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "error", signal: controller.signal, body: row.body,
        headers: {
          ...(direct ? this.options.credential.directHeaders : undefined),
          "content-type": "application/json", "user-agent": RUN_EVENTS_USER_AGENT, "idempotency-key": row.noticeId,
          ...auth
        }
      });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      // Direct acknowledgement depends on headers, not an unused receiver body that may fail or stall.
      if (direct) void response.body?.cancel().catch(() => {});
      else answer = await limitedText(response);
    } catch {
      status = null;
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
    const now = new Date().toISOString();
    try {
      if (status !== null && (direct ? status >= 200 && status < 300 : status === 202)) {
        const accepted = direct ? { eventId: null, webhookStatus: "targeted" } : parseAccepted(answer);
        await this.options.notices.sent(row.noticeId, now, accepted, status);
        return;
      }
      if (status !== null && FINAL_STATUSES.has(status)) {
        const code = (direct ? undefined : errorCode(answer)) ?? `http_${status}`;
        await this.options.notices.rejected(row.noticeId, now, status, code);
        this.log(`omega serve: run events refused notice ${row.noticeId} with ${status} ${code}; it will not be sent again.`);
        return;
      }
      const code = status === null ? "no_answer" : (direct ? undefined : errorCode(answer)) ?? `http_${status}`;
      const waitMs = (status === 429 || status === 503 ? retryAfterMs(retryAfter) : undefined) ?? this.backoffMs(row.tries + 1);
      await this.options.notices.retryLater(row.noticeId, new Date(Date.now() + waitMs).toISOString(), status, code);
    } catch (error) {
      this.log(`omega serve: run events could not record a try of notice ${row.noticeId} (${error instanceof Error ? error.name : "error"}).`);
    }
  }

  /** The wait before try `n + 1`: the first wait, doubling, at most the longest, each varied by up to 20 %. */
  private backoffMs(tries: number): number {
    const first = this.options.retry?.firstMs ?? FIRST_RETRY_MS;
    const most = this.options.retry?.maxMs ?? MAX_RETRY_MS;
    const base = Math.min(most, first * 2 ** Math.min(30, Math.max(0, tries - 1)));
    return Math.round(base * (0.8 + Math.random() * 0.4));
  }

  /** Expires notices too old to send, caps the queue and purges settled notices (at most once a minute). */
  private async housekeeping(force: boolean): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastHousekeeping < HOUSEKEEPING_MS) return;
    this.lastHousekeeping = now;
    const at = new Date(now).toISOString();
    const expired = await this.options.notices.expire(new Date(now - EXPIRE_AFTER_MS).toISOString(), at);
    const capped = await this.options.notices.capPending(MAX_PENDING, at);
    if (expired > 0) this.log(`omega serve: run events expired ${expired} notice(s) not sent within 72 hours.`);
    if (capped > 0) this.log(`omega serve: run events expired the ${capped} oldest notice(s): more than ${MAX_PENDING} were waiting.`);
    await this.options.notices.purge(new Date(now - PURGE_AFTER_MS).toISOString());
    this.settleOwned();
  }

  private log(line: string): void {
    (this.options.log ?? ((text: string) => { process.stderr.write(`${text}\n`); }))(line);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
}

/** At most the first 4 KiB of an answer's body, as text; the rest is not read. */
async function limitedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < ANSWER_LIMIT) {
      const { done, value } = await reader.read();
      if (done || value === undefined) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(Math.min(size, ANSWER_LIMIT));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, Math.min(chunk.length, bytes.length - offset));
    bytes.set(part, offset);
    offset += part.length;
    if (offset >= bytes.length) break;
  }
  return new TextDecoder().decode(bytes);
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
}

/** The event id and webhook status of a 202 answer, when it says them. */
function parseAccepted(text: string): { readonly eventId: string | null; readonly webhookStatus: string | null } {
  const body = parseJson(text) as { event_id?: unknown; webhook?: unknown } | null | undefined;
  const event = typeof body === "object" && body !== null ? body.event_id : undefined;
  const webhook = typeof body === "object" && body !== null ? body.webhook : undefined;
  const eventId = typeof event === "string" && /^evt_[0-9A-HJKMNP-TV-Z]{26}$/.test(event) ? event : null;
  const webhookStatus = webhook === "none" || webhook === "targeted" || webhook === "unmatched" ? webhook : null;
  return { eventId, webhookStatus };
}

/** An error answer's code (`{"error": {"code": ...}}`), when it is one. */
function errorCode(text: string): string | undefined {
  const body = parseJson(text);
  const error = typeof body === "object" && body !== null ? (body as { error?: unknown }).error : undefined;
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && CODE.test(code) ? code : undefined;
}

/** Retry-After in seconds or as a date, at most 15 minutes; undefined when absent or unreadable. */
function retryAfterMs(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return Math.min(ms, MAX_RETRY_AFTER_MS);
}
