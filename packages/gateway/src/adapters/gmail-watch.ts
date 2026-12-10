interface GmailWatchOptions {
  readonly accessToken: () => Promise<string>;
  readonly topicName: string;
  readonly labelIds?: readonly string[];
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  /** Whole-operation budgets, including token acquisition and response consumption. */
  readonly deadlineMs?: { readonly watch?: number; readonly stop?: number };
  readonly onError?: (code: "watch_failed" | "watch_refused") => void;
}
type WatchResult = { historyId: string; expiration: number };
type Timer = { cancel(): void };
interface Session {
  stopped: boolean;
  failures: number;
  timer: Timer | undefined;
  started: Promise<WatchResult> | undefined;
  pending: Promise<WatchResult> | undefined;
  previousStop: Promise<void> | undefined;
  stopping: Promise<void> | undefined;
}
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const TOPIC = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/[A-Za-z][A-Za-z0-9._~%+-]{2,254}$/;
/** Whether `topicName` is a full Pub/Sub topic name, `projects/<project-id>/topics/<topic-id>`; the syntax {@link createGmailWatch} enforces. */
export function isGmailWatchTopicName(topicName: unknown): topicName is string {
  // Check the entire match too: JavaScript's $ also matches before a final newline.
  return typeof topicName === "string" && TOPIC.exec(topicName)?.[0] === topicName;
}
class WatchHttpError extends Error {
  constructor(readonly status: number) { super(`Gmail watch failed (HTTP ${status})`); }
}
const malformed = () => new Error("Gmail watch response malformed");
const newSession = (previousStop?: Promise<void>): Session => ({ stopped: false, failures: 0, timer: undefined,
  started: undefined, pending: undefined, previousStop, stopping: undefined });

/** One host-owned mailbox watch. Tokens and provider error bodies never escape through errors or callbacks. */
export function createGmailWatch(options: GmailWatchOptions): { start(): Promise<WatchResult>; stop(): Promise<void> } {
  const topicName = options.topicName;
  if (!isGmailWatchTopicName(topicName)) throw new TypeError("Invalid Gmail watch topic name");
  const doFetch = options.fetch ?? fetch, now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number): Timer => {
    const timer = setTimeout(fn, ms); return { cancel: () => clearTimeout(timer) };
  });
  const body = JSON.stringify({ topicName, labelIds: options.labelIds ?? ["INBOX"], labelFilterBehavior: "include" });
  const watchDeadline = options.deadlineMs?.watch ?? 30_000, stopDeadline = options.deadlineMs?.stop ?? 10_000;
  let current: Session | undefined;

  async function withDeadline<T>(ms: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: Timer | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimer(() => {
        // Settle even when the token supplier or transport ignores cancellation.
        reject(new Error("Gmail watch timed out")); controller.abort();
      }, ms);
    });
    try { return await Promise.race([expired, operation(controller.signal)]); }
    finally { try { timer?.cancel(); } catch { /* Timer cleanup is best effort. */ } }
  }
  function register(session: Session): Promise<WatchResult> {
    return withDeadline(watchDeadline, async signal => {
      let response: Response;
      try {
        const token = await options.accessToken();
        // A late token must not create a watch after shutdown or its deadline.
        if (session.stopped || signal.aborted) throw new Error("Gmail watch failed");
        response = await doFetch(`${BASE}/watch`, { method: "POST", redirect: "error", signal,
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body });
      } catch { throw new Error("Gmail watch failed"); }
      if (!response.ok) {
        try { await response.body?.cancel(); } catch { /* Never expose provider/transport errors. */ }
        throw new WatchHttpError(response.status);
      }
      let value: unknown;
      try { value = await response.json(); } catch { throw malformed(); }
      if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed();
      const data = value as { historyId?: unknown; expiration?: unknown };
      if (typeof data.historyId !== "string" || !data.historyId || typeof data.expiration !== "string" || !/^[0-9]+$/.test(data.expiration)) throw malformed();
      const expiration = Number(data.expiration);
      if (!Number.isSafeInteger(expiration) || expiration <= 0) throw malformed();
      return { historyId: data.historyId, expiration };
    });
  }
  const renewalDelay = (expiration: number) => Math.min(6 * DAY, Math.max(HOUR, expiration - now() - DAY));
  function schedule(session: Session, ms: number): void {
    if (session.stopped) return;
    session.timer = setTimer(() => {
      session.timer = undefined;
      if (!session.stopped) void renew(session);
    }, ms);
  }
  async function renew(session: Session): Promise<void> {
    try {
      session.pending = register(session);
      const result = await session.pending;
      if (session.stopped) return;
      session.failures = 0; schedule(session, renewalDelay(result.expiration));
    } catch (error) {
      if (session.stopped) return;
      const refused = error instanceof WatchHttpError && (error.status === 401 || error.status === 403);
      session.failures = refused ? 3 : Math.min(3, session.failures + 1);
      try { options.onError?.(refused ? "watch_refused" : "watch_failed"); } catch { /* Observers must not break retries. */ }
      schedule(session, session.failures === 1 ? MINUTE : session.failures === 2 ? 5 * MINUTE : 30 * MINUTE);
    } finally { session.pending = undefined; }
  }
  return {
    start() {
      if (current && !current.stopped && current.started) return current.started;
      const previousStop = current?.stopping, session = newSession(previousStop); current = session;
      session.started = (async () => {
        // A restart cannot race the preceding lifecycle's stop request.
        await previousStop;
        session.previousStop = undefined;
        if (session.stopped) throw new Error("Gmail watch failed");
        try {
          session.pending = register(session);
          const result = await session.pending;
          schedule(session, renewalDelay(result.expiration));
          return result;
        } finally { session.pending = undefined; }
      })();
      // An initial failure is reported to the caller, not retried in the background.
      void session.started.catch(() => { if (!session.stopped) session.started = undefined; });
      return session.started;
    },
    stop() {
      const session = current ?? (current = newSession());
      if (session.stopping) return session.stopping;
      session.stopped = true;
      try { session.timer?.cancel(); } catch { /* Best effort even with a failing timer implementation. */ }
      session.timer = undefined;
      // A stopped restart has issued no watch yet; reuse its existing shutdown barrier
      // rather than extending the bound with another stop request.
      if (session.previousStop) return session.stopping = session.previousStop;
      session.stopping = (async () => {
        // Stop after any already-issued watch, so a late success cannot reactivate it.
        await session.started?.catch(() => {});
        await session.pending?.catch(() => {});
        try {
          await withDeadline(stopDeadline, async signal => {
            const token = await options.accessToken();
            if (signal.aborted) return;
            const response = await doFetch(`${BASE}/stop`, { method: "POST", redirect: "error", signal,
              headers: { authorization: `Bearer ${token}` } });
            await response.body?.cancel();
          });
        } catch { /* Stop is best effort and never exposes credentials or provider errors. */ }
      })();
      return session.stopping;
    }
  };
}
