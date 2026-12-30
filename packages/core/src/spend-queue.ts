/**
 * Work that spends a budget, let in one step at a time as the money allows.
 *
 * A step (one model call) that starts holds what it is expected to cost until it settles. While the holds and the money
 * spent leave no room for the next step it waits, instead of being refused: a refused step is lost for good, and the
 * steps in flight often cost less than they hold. So a budget is overspent by no more than what the steps already
 * running still cost, and no step is refused while money is left.
 *
 * - A step is refused only once its budget is reached, and then every waiting step is, at once.
 * - A step that finds nothing in flight in its budget starts, whatever it is expected to cost: a wait always ends.
 * - Waiting steps start in the order they asked, those that plan work (`plans`) behind the others. One that has no room
 *   keeps its place: a later, smaller step of the same budget does not pass it.
 * - The teams that plan at once hold at most a tenth of the money left, or are one team (`asSpendTeam`): what a plan
 *   asks for costs far more than the plan, and money spent on plans nobody can pay for any more finishes nothing. A team
 *   stops counting as soon as its work asks for its place. A society with no other team beside it is never held up.
 * - A canceled step leaves the queue and holds nothing, also when its call does not stop on the cancel: what does not
 *   answer cannot make the others wait for ever.
 *
 * Time spent waiting here is not work: a time limit made with `createWorkClock` stops meanwhile.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { estimateRequestTokens } from "./spend-budget.js";
import type { ModelRequest } from "./types.js";

/** A limit in one unit (tokens or dollars), and what is spent of it. */
export interface SpendLimit {
  readonly limit: number;
  readonly spent: () => number;
}

/** What one step is expected to spend of one limit. */
export interface SpendHold {
  readonly of: SpendLimit;
  readonly amount: number;
  /** The step holds the amount but does not wait for room in this limit. */
  readonly waits?: false;
}

/** One step that asks for a place in its budgets. */
export interface SpendStep {
  readonly holds: readonly SpendHold[];
  /** Why no step may start any more, or undefined while money is left. */
  readonly refusal: () => unknown;
  /** The step plans its team's work, which spends the same budget: it goes behind work that waits. */
  readonly plans?: boolean;
  readonly signal?: AbortSignal | undefined;
}

/** Lets the steps of one run start as its budgets have room for them. */
export interface SpendQueue {
  /**
   * Starts `step`, or lets it wait. Gives the function that ends its hold: call it once what the step really cost is
   * counted. Throws, or rejects, with the step's `refusal`, or with its signal's reason when it is canceled first.
   */
  readonly start: (step: SpendStep) => (() => void) | Promise<() => void>;
  /** How many steps wait now. */
  readonly waiting: () => number;
  /** What the steps in flight hold of `limit` now. */
  readonly held: (limit: SpendLimit) => number;
}

interface Waiting {
  readonly step: SpendStep;
  readonly team: object;
  readonly go: (end: () => void) => void;
  readonly refuse: (error: unknown) => void;
}

const teams = new AsyncLocalStorage<object>();
/** Runs `work` as one team: the calls it makes, in every spend queue, are that team's planning and that team's work. */
export function asSpendTeam<T>(work: () => T): T {
  return teams.run({}, work);
}

/** The share of the money left that the teams planning at once may hold. */
const PLANNING_SHARE = 0.1;
/** How long a team that has planned counts as planning at most, while its work has not asked for its place. */
const PLANNED_WORK_ASKS_WITHIN_MS = 1_000;

/** A team that plans: from its first planning step until its work asks. */
interface PlanningTeam {
  /** The holds of its steps in flight, or of the last one that finished. */
  holds: SpendHold[];
  running: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
}

/** One queue for all the steps of a run. The steps name their limits, so one queue serves several budgets at once. */
export function createSpendQueue(): SpendQueue {
  const running = new Map<SpendLimit, Set<SpendHold>>();
  const planning = new Map<object, PlanningTeam>();
  /** The teams whose work has asked for its place. */
  const begun = new WeakSet<object>();
  let queue: Waiting[] = [];

  const held = (limit: SpendLimit): number => {
    let sum = 0;
    for (const hold of running.get(limit) ?? []) sum += hold.amount;
    return sum;
  };
  const waitsFor = (step: SpendStep): SpendHold[] =>
    step.holds.filter((hold) => hold.waits !== false);
  /** Work goes first, then the planning of a team that is at it, then that of a new team. */
  const rank = (step: SpendStep, team: object): number =>
    step.plans !== true ? 0 : planning.has(team) || begun.has(team) ? 1 : 2;
  /** Whether one more team may plan beside those that do. */
  const teamHasRoom = ({ of, amount }: SpendHold): boolean => {
    let plans = 0;
    let work = held(of);
    for (const team of planning.values()) {
      for (const hold of team.holds) {
        if (hold.of !== of) continue;
        plans += hold.amount;
        if (running.get(of)?.has(hold) === true) work -= hold.amount;
      }
    }
    return plans === 0 || plans + amount <= (of.limit - of.spent() - work) * PLANNING_SHARE;
  };
  const hasRoom = (step: SpendStep, team: object): boolean => {
    const waits = waitsFor(step);
    // A call starts when no call is in flight in any budget it needs; its real usage may exceed the remaining estimate.
    if (waits.length > 0 && waits.every((hold) => held(hold.of) === 0))
      return waits.every((hold) => hold.of.spent() < hold.of.limit);
    return waits.every(
      (hold) =>
        (!running.has(hold.of) || hold.of.spent() + held(hold.of) + hold.amount <= hold.of.limit) &&
        (rank(step, team) < 2 || teamHasRoom(hold)),
    );
  };

  const stopPlanning = (team: object): void => {
    clearTimeout(planning.get(team)?.timer);
    if (planning.delete(team)) startWaiting();
  };
  /** Counts a team's planning step; what it gives is called when the step ends. */
  const plan = (team: object, holds: readonly SpendHold[]): (() => void) => {
    const state = planning.get(team) ?? { holds: [], running: 0 };
    planning.set(team, state);
    clearTimeout(state.timer);
    state.holds = state.running === 0 ? [...holds] : [...state.holds, ...holds];
    state.running += 1;
    return () => {
      state.running -= 1;
      if (state.running > 0) state.holds = state.holds.filter((hold) => !holds.includes(hold));
      else if (planning.get(team) === state)
        state.timer = setTimeout(() => stopPlanning(team), PLANNED_WORK_ASKS_WITHIN_MS);
    };
  };

  const begin = (step: SpendStep, team: object): (() => void) => {
    // Its own objects: one hold given to two steps must count twice.
    const mine = step.holds.map((hold) => ({ ...hold }));
    for (const hold of mine) {
      const holds = running.get(hold.of) ?? new Set();
      running.set(hold.of, holds.add(hold));
    }
    const planned = step.plans === true && !begun.has(team) ? plan(team, mine) : undefined;
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      step.signal?.removeEventListener("abort", end);
      for (const hold of mine) {
        const holds = running.get(hold.of);
        holds?.delete(hold);
        if (holds?.size === 0) running.delete(hold.of);
      }
      planned?.();
      startWaiting();
    };
    step.signal?.addEventListener("abort", end, { once: true });
    return end;
  };
  const startWaiting = (): void => {
    for (const { step, refuse } of [...queue]) {
      const refusal = step.refusal();
      if (refusal !== undefined) refuse(refusal);
    }
    // One at a time: a team whose planning starts puts its other planning steps before those of new teams.
    for (let next = nextToStart(); next !== undefined; next = nextToStart())
      next.go(begin(next.step, next.team));
  };
  const nextToStart = (): Waiting | undefined => {
    const full = new Set<SpendLimit>();
    for (const wanted of [0, 1, 2]) {
      for (const entry of queue) {
        if (rank(entry.step, entry.team) !== wanted) continue;
        const waits = waitsFor(entry.step);
        if (waits.some((hold) => full.has(hold.of))) continue;
        if (hasRoom(entry.step, entry.team)) return entry;
        for (const hold of waits) full.add(hold.of);
      }
    }
    return undefined;
  };

  return {
    start(step) {
      const { signal } = step;
      if (signal?.aborted === true) throw abortReason(signal);
      const refusal = step.refusal();
      if (refusal !== undefined) throw refusal;
      const team = teams.getStore() ?? {};
      if (step.plans !== true && !begun.has(team)) {
        begun.add(team);
        // Once its other parts, which ask in the same task, are in the queue too.
        if (planning.has(team)) setTimeout(() => stopPlanning(team), 0);
      }
      const waits = waitsFor(step);
      const behind = queue.some(
        (entry) =>
          rank(entry.step, entry.team) <= rank(step, team) &&
          waitsFor(entry.step).some((hold) => waits.some((mine) => mine.of === hold.of)),
      );
      if (!behind && hasRoom(step, team)) return begin(step, team);
      return new Promise<() => void>((resolve, reject) => {
        const resumeClock = pauseWorkClock();
        const leave = (): void => {
          queue = queue.filter((other) => other !== entry);
          signal?.removeEventListener("abort", onAbort);
          resumeClock();
        };
        const entry: Waiting = {
          step,
          team,
          go(end) {
            leave();
            resolve(end);
          },
          refuse(error) {
            leave();
            reject(error);
          },
        };
        const onAbort = (): void => {
          entry.refuse(abortReason(signal!));
          startWaiting();
        };
        queue = [...queue, entry];
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    waiting: () => queue.length,
    held,
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The work was canceled.", "AbortError");
}

/** The input tokens to hold for a call: its messages and its tools as they are sent, at about four characters a token. */
export function expectedInputTokens(request: Pick<ModelRequest, "messages" | "tools">): number {
  // A tool's metadata stays here: counted, it can make a call hold a quarter more than it uses.
  const sent = (request.tools ?? []).map(({ metadata: _metadata, ...tool }) => tool);
  return estimateRequestTokens(request.messages ?? [], 0, sent).inputTokens;
}

/** The output expected of a call before any call has finished. */
const FIRST_OUTPUT_TOKENS = 1_024;

/** The output tokens to expect of the next call: the mean of the calls that finished, 1,024 before the first one. */
export interface OutputEstimate {
  /** The tokens to hold for a call that may answer with at most `max`. */
  readonly expected: (max?: number) => number;
  readonly finished: (outputTokens: number | undefined) => void;
}

/** Learns from the calls of a run how long an answer to expect from the next one. */
export function createOutputEstimate(): OutputEstimate {
  let calls = 0;
  let total = 0;
  return {
    expected: (max = Number.POSITIVE_INFINITY) =>
      Math.min(max, calls === 0 ? FIRST_OUTPUT_TOKENS : Math.ceil(total / calls)),
    finished(outputTokens) {
      if (outputTokens === undefined || !Number.isFinite(outputTokens) || outputTokens < 0) return;
      calls += 1;
      total += outputTokens;
    },
  };
}

/** How much of what they were expected to cost the finished calls of a run did cost: 1 before the first one. */
export interface SpendScale {
  /** What to hold for a call that is expected to cost `amount`. */
  readonly scaled: (amount: number) => number;
  /** A finished call: what was expected for its input and the output it gave, and what it cost. */
  readonly finished: (expected: number, cost: number) => void;
}

/**
 * Four characters a token and the full input price are guesses: cached input can cost a tenth of it. Held as guessed,
 * calls that fit the budget would wait for each other, and a run would take longer than it has to.
 */
export function createSpendScale(): SpendScale {
  let expectedSum = 0;
  let costSum = 0;
  return {
    scaled: (amount) =>
      expectedSum > 0 && costSum > 0 ? (amount * costSum) / expectedSum : amount,
    finished(expected, cost) {
      if (!(expected > 0 && cost >= 0 && Number.isFinite(expected + cost))) return;
      expectedSum += expected;
      costSum += cost;
    },
  };
}

interface Pausable {
  readonly pause: () => void;
  readonly resume: () => void;
}
const clocks = new AsyncLocalStorage<Pausable>();
function pauseWorkClock(): () => void {
  const clock = clocks.getStore();
  clock?.pause();
  return () => clock?.resume();
}

/** A time limit on some work that does not run while the work waits for its budget. */
export interface WorkClock {
  /** Runs the work on this clock: a call it makes that waits for its budget stops the clock meanwhile. */
  readonly run: <T>(work: () => T) => T;
  /** Settles once the work has used its time, or, waiting or not, `atMost` has passed. */
  readonly expired: Promise<void>;
  /** Whether the work has waited for its budget. */
  readonly waited: () => boolean;
  readonly stop: () => void;
}

/** A clock that gives `ms` of work time and never lasts longer than `atMost` in all. */
export function createWorkClock(ms: number, atMost: number = Number.POSITIVE_INFINITY): WorkClock {
  const outer = clocks.getStore();
  const startedAt = performance.now();
  let expire: () => void = () => undefined;
  const expired = new Promise<void>((resolve) => {
    expire = resolve;
  });
  let waitedMs = 0;
  let waitingSince = 0;
  let waiting = 0;
  let waited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    clearTimeout(timer);
    if (stopped) return; // A call can begin or end its wait after the work is over.
    const workLeft = waiting > 0 ? Number.POSITIVE_INFINITY : ms + waitedMs - since();
    const left = Math.min(workLeft, atMost - since());
    if (left === Number.POSITIVE_INFINITY) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, left));
    timer = setTimeout(() => (delay === left || left <= 0 ? expire() : arm()), delay);
  };
  const since = (): number => performance.now() - startedAt;
  const clock: Pausable = {
    pause() {
      outer?.pause();
      waited = true;
      waiting += 1;
      if (waiting > 1) return;
      waitingSince = since();
      arm();
    },
    resume() {
      outer?.resume();
      waiting -= 1;
      if (waiting > 0) return;
      waitedMs += since() - waitingSince;
      arm();
    },
  };
  let stopped = false;
  const stop = (): void => {
    stopped = true;
    clearTimeout(timer);
  };
  arm();
  return {
    run(work) {
      try {
        return clocks.run(clock, work);
      } catch (error) {
        stop();
        throw error;
      }
    },
    expired,
    waited: () => waited,
    stop,
  };
}
const MAX_TIMER_MS = 2_147_483_647;

/** `work`, rejected with `late()` once it has used `ms`; the time it waits for its budget is not counted. */
export async function withinWorkTime<T>(
  ms: number,
  work: () => Promise<T>,
  late: () => Error,
): Promise<T> {
  const clock = createWorkClock(ms);
  try {
    return await Promise.race([
      clock.run(work),
      clock.expired.then(() => {
        throw late();
      }),
    ]);
  } finally {
    clock.stop();
  }
}
