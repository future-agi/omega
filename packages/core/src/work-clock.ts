/**
 * Time limits on the work of a society's members that stand still while that work waits for a person.
 *
 * A member that asks a person to approve a command does no work until the answer comes, and the person may be away. So:
 * - A member's clock stands from its question to the answer, also while the question waits behind another member's.
 * - A team's clock stands while at least one of its members waits and no other member works. With one still at work it runs.
 * - A team started by a member is part of that member's work: while the whole inner team waits, the member waits too.
 *
 * The caller's own total can count every second (`countsEverything`): `omega society run --max-seconds` ends at the time it
 * names, also when nobody ever answers.
 *
 * @omega/cli, whose approval cards ask the person, finds `societyClocks` under its symbol: no name of the public API.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** The longest delay Node's timers take. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * Limits of one clock that end this close together end at once. Members stopped by their team's limit then stop in the same
 * turn, and the question of one does not come up for a moment because another's was closed.
 */
const TOGETHER_MS = 5;

interface Limit {
  leftMs: number;
  /** When its timer was set (`performance.now()`), while the clock runs. */
  since: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly end: () => void;
}

const EVERYTHING = "everything counts";
const around = new AsyncLocalStorage<WorkClock | typeof EVERYTHING>();

export class WorkClock {
  private readonly parent: WorkClock | undefined;
  private readonly countsEverything: boolean;
  private readonly now: () => number;
  /** The clocks of the work inside this work: a team's members, a member's own team. */
  private readonly inner = new Set<WorkClock>();
  private readonly limits = new Set<Limit>();
  private questions = 0;
  private stoodBeforeMs = 0;
  private standsSince: number | undefined;
  private over = false;

  /** `now` is the clock the owner measures its limits with; it is read only when this clock stops and goes on. */
  constructor(of: "team" | "member", now: () => number = Date.now) {
    const outer = around.getStore();
    this.parent = outer instanceof WorkClock ? outer : undefined;
    this.countsEverything =
      of === "team" && (outer === EVERYTHING || this.parent?.countsEverything === true);
    this.now = now;
    this.parent?.inner.add(this);
    this.parent?.look();
  }

  /** Runs `work` as this clock's work: the questions it asks, and the clocks it starts, belong to it. */
  run<T>(work: () => T): T {
    return around.run(this, work);
  }

  /** How long the clock has stood still so far, in milliseconds. */
  stoodMs(): number {
    return (
      this.stoodBeforeMs +
      (this.standsSince === undefined ? 0 : Math.max(0, this.now() - this.standsSince))
    );
  }

  /** Calls `end` once after `ms` milliseconds of work. The function it returns takes that back. */
  after(ms: number, end: () => void): () => void {
    if (this.over || ms === Number.POSITIVE_INFINITY) return () => undefined;
    const limit: Limit = { leftMs: Math.max(0, ms), since: 0, timer: undefined, end };
    this.limits.add(limit);
    if (this.standsSince === undefined) this.arm(limit);
    return () => {
      clearTimeout(limit.timer);
      this.limits.delete(limit);
    };
  }

  /** A question to a person is open, or waits its turn. The function it returns says that it is answered or closed. */
  asks(): () => void {
    let open = true;
    this.questions += 1;
    this.look();
    return () => {
      if (!open) return;
      open = false;
      this.questions -= 1;
      this.look();
    };
  }

  /** The work is over. */
  stop(): void {
    this.over = true;
    for (const limit of this.limits) clearTimeout(limit.timer);
    this.limits.clear();
    this.look();
    this.parent?.inner.delete(this);
    this.parent?.look();
  }

  private stands(): boolean {
    if (this.over || this.countsEverything) return false;
    let waits = this.questions > 0;
    for (const clock of this.inner) {
      if (clock.standsSince === undefined) return false;
      waits = true;
    }
    return waits;
  }

  private look(): void {
    const stands = this.stands();
    if (stands === (this.standsSince !== undefined)) return;
    if (stands) {
      this.standsSince = this.now();
      for (const limit of this.limits) {
        clearTimeout(limit.timer);
        limit.leftMs = Math.max(0, limit.leftMs - (performance.now() - limit.since));
      }
    } else {
      this.stoodBeforeMs = this.stoodMs();
      this.standsSince = undefined;
      for (const limit of this.limits) this.arm(limit);
    }
    this.parent?.look();
  }

  private arm(limit: Limit): void {
    limit.since = performance.now();
    const delay = Math.min(MAX_TIMER_MS, limit.leftMs);
    limit.timer = setTimeout(() => {
      limit.leftMs -= delay;
      if (limit.leftMs > 0) this.arm(limit);
      else this.end(limit);
    }, delay);
  }

  private end(first: Limit): void {
    const now = performance.now();
    const due = [...this.limits].filter(
      (limit) => limit === first || limit.leftMs - (now - limit.since) <= TOGETHER_MS,
    );
    for (const limit of due) {
      clearTimeout(limit.timer);
      this.limits.delete(limit);
    }
    for (const limit of due) limit.end();
  }
}

/** Runs `work` on a clock of its own, made with `now`, which ends with it. Gives the work's own promise: nobody hears of its end later. */
export function onWorkClock<T>(
  of: "team" | "member",
  now: (() => number) | undefined,
  work: () => T | Promise<T>,
): Promise<T> {
  const clock = new WorkClock(of, now);
  const over = (): void => clock.stop();
  try {
    const result = Promise.resolve(clock.run(work));
    result.then(over, over);
    return result;
  } catch (error) {
    over();
    throw error;
  }
}

/** The clock of the work this is called from, or a new one outside of any. */
export function currentWorkClock(): WorkClock {
  const clock = around.getStore();
  return clock instanceof WorkClock ? clock : new WorkClock("team");
}

/** Waits for `work` until one of the limits is reached. False when a limit ended the wait. */
export async function settlesInTime(
  work: Promise<void>,
  limits: readonly (readonly [clock: WorkClock, ms: number])[],
): Promise<boolean> {
  const least = Math.min(...limits.map(([, ms]) => ms));
  if (!Number.isSafeInteger(least) || least < 0)
    throw new RangeError(
      `Society timeout must be a non-negative safe integer, got ${String(least)}.`,
    );
  let inTime = true;
  const takeBack: (() => void)[] = [];
  const timeUp = new Promise<void>((resolve) => {
    for (const [clock, ms] of limits)
      takeBack.push(
        clock.after(ms, () => {
          inTime = false;
          resolve();
        }),
      );
  });
  try {
    await Promise.race([work, timeUp]);
  } finally {
    for (const cancel of takeBack) cancel();
  }
  return inTime;
}

export interface SocietyClocks {
  readonly WorkClock: typeof WorkClock;
  /** Says that the work this is called from asks a person now; the function it returns, that it no longer does. */
  readonly asksPerson: () => () => void;
  /** The teams `work` starts count every second against their total. A member's own limit still stands while it waits. */
  readonly countsEverything: <T>(work: () => T) => T;
}

const societyClocks: SocietyClocks = {
  WorkClock,
  asksPerson() {
    const clock = around.getStore();
    return clock instanceof WorkClock ? clock.asks() : () => undefined;
  },
  countsEverything: (work) => around.run(EVERYTHING, work),
};
Object.defineProperty(globalThis, Symbol.for("omega.society.clocks"), {
  value: societyClocks,
  configurable: true,
  writable: true,
});
