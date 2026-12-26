/**
 * The clock of the look at a finished answer (`createChatModelSkepticVerifier` in omega-runtime.ts).
 *
 * The answer is written when the look begins, and it is shown when the look has ended. Of 1,420 recorded looks half took 2
 * seconds, and nine took more than 20, one of them 270; none of the nine had found anything. In a night in which a provider
 * was slow, four of 42 took one to eight minutes, while no other request of the same chats took 40 seconds. So a look that
 * says nothing for {@link LOOK_MS} is dropped, and the answer is shown as it stands, unverified.
 */
export const LOOK_MS = 20_000;

export interface LookClock {
  /** Ends the request of the look with the turn, or when the look is late. */
  readonly signal: AbortSignal;
  /** The look said something: its time begins anew. */
  heard(): void;
  isLate(): boolean;
  /** `work`, or a rejection as soon as the look is late, also when a provider does not listen to the signal. */
  within<T>(work: Promise<T>): Promise<T>;
  stop(): void;
}

export function startLookClock(turn: AbortSignal | undefined, ms: number = LOOK_MS): LookClock {
  const late = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heard = (): void => {
    clearTimeout(timer);
    if (!late.signal.aborted)
      timer = setTimeout(() => late.abort(new Error("the look said nothing in time")), ms);
  };
  const isOver = new Promise<never>((_resolve, reject) => {
    late.signal.addEventListener("abort", () => reject(late.signal.reason as Error), {
      once: true,
    });
  });
  isOver.catch(() => undefined);
  heard();
  return {
    signal: turn === undefined ? late.signal : AbortSignal.any([turn, late.signal]),
    heard,
    isLate: () => late.signal.aborted,
    within: (work) => Promise.race([work, isOver]),
    stop: () => clearTimeout(timer),
  };
}
