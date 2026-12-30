/**
 * The chat sessions of `omega web` that `POST /api/chat` and `/api/chat/stream` keep. A caller names them freely, and each
 * holds its whole conversation, so without a limit a server that runs for weeks only grows. A session ends when nobody has
 * used it for as long as a login lasts, and the one used longest ago ends when there are too many. One that is answering
 * stays. The next message to a session that ended begins a new conversation.
 */
import { getHeapStatistics } from "node:v8";

/** As long as a login of `omega web` lasts. */
export const WEB_SESSION_IDLE_MS = 8 * 60 * 60_000;
/** As many as the page keeps conversations (WEB_CONVERSATIONS_MAX). */
export const WEB_SESSIONS_MAX = 200;
/** The part of the heap this process may use (not of what it has so far) at which cold web sessions are reclaimed. */
export const WEB_HEAP_PRESSURE_PCT = 0.9;

export interface WebSessionLimits<Session extends { readonly history: readonly unknown[] }> {
  /** The session `id` of `sessions`, made when there is none. It stays at least until `release` is called, once per use. */
  use(sessions: Map<string, Session>, id: string): { readonly session: Session; release(): void };
  /** Check heap pressure and reclaim cold sessions. */
  checkHeap(): void;
  /** The server stops: every session ends. */
  end(): void;
}

/** The fields of `v8.getHeapStatistics()` that are read. */
export interface WebHeapUsage {
  readonly used_heap_size: number;
  readonly heap_size_limit: number;
}

interface Kept<Session> {
  /** The sessions of one login. */
  readonly sessions: Map<string, Session>;
  readonly id: string;
  /** How many requests use the session now. */
  uses: number;
  usedAt: number;
}

export function createWebSessionLimits<Session extends { readonly history: readonly unknown[] }>(
  make: () => Session,
  {
    idleMs = WEB_SESSION_IDLE_MS,
    max = WEB_SESSIONS_MAX,
    heapPressurePct = WEB_HEAP_PRESSURE_PCT,
    heapUsage = getHeapStatistics,
  }: {
    readonly idleMs?: number;
    readonly max?: number;
    readonly heapPressurePct?: number;
    readonly heapUsage?: () => WebHeapUsage;
  } = {},
): WebSessionLimits<Session> {
  /** Of every login, the one used longest ago first. */
  const all = new Map<Session, Kept<Session>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isEnding = false;

  const drop = (session: Session, { sessions, id }: Kept<Session>): void => {
    all.delete(session);
    if (sessions.get(id) === session) sessions.delete(id);
  };

  const checkHeap = (): void => {
    if (heapPressurePct <= 0 || heapPressurePct > 1) return;
    const { used_heap_size: used, heap_size_limit: limit } = heapUsage();
    if (limit <= 0 || used / limit < heapPressurePct) return;
    // Reclaim cold sessions in LRU order. Active requests are always retained.
    for (const [session, kept] of all) {
      if (kept.uses > 0) continue;
      drop(session, kept);
      if (all.size <= Math.max(1, Math.floor(max * 0.75))) break;
    }
  };

  /** Ends what is over the limits, and looks again when the next one can be. */
  const tidy = (): void => {
    clearTimeout(timer);
    timer = undefined;
    checkHeap();
    const now = Date.now();
    for (const [session, kept] of all) {
      if (kept.uses > 0) continue;
      const left = kept.usedAt + idleMs - now;
      if (left > 0 && all.size <= max && !isEnding) {
        timer = setTimeout(tidy, left);
        timer.unref(); // It must not keep the program alive.
        return;
      }
      drop(session, kept);
    }
  };

  return {
    use(sessions, id) {
      const session = sessions.get(id) ?? make();
      const kept = all.get(session) ?? { sessions, id, uses: 0, usedAt: 0 };
      kept.uses += 1;
      sessions.set(id, session);
      all.set(session, kept);
      tidy();
      return {
        session,
        release() {
          kept.uses -= 1;
          kept.usedAt = Date.now();
          // Used last, ended last.
          all.delete(session);
          all.set(session, kept);
          // Nothing was said in it: its only request failed.
          if (kept.uses === 0 && session.history.length === 0) drop(session, kept);
          tidy();
        },
      };
    },
    checkHeap,
    end() {
      isEnding = true;
      tidy();
    },
  };
}
