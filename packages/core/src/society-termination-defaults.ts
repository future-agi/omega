import { DEFAULT_SOCIETY_DEBATE_FAN_OUT, DEFAULT_SOCIETY_DEBATE_ROUNDS } from "./society-debate.js";

/**
 * The society runtime's default subtask-run cap, shared by the runtime (`termination.maxSubtaskRuns`),
 * `runSocietyTree` (a charter's `budget.steps` never exceeds it unless the caller sets its own cap) and
 * `delegate_to_society` (its root charter's steps when the host sets no `termination.maxSubtaskRuns`).
 * Internal: not re-exported from the package index.
 */
export const DEFAULT_SOCIETY_MAX_SUBTASK_RUNS = 20;

/**
 * The society runtime's default whole-run wall clock (`termination.maxWallClockMs`) when each subtask makes
 * one member call and no worker is set (`placeholderWorkers: true`). Internal: not re-exported from the
 * package index.
 */
export const DEFAULT_SOCIETY_MAX_WALL_CLOCK_MS = 60_000;

/**
 * The shortest default whole-run wall clock of a society, or of a society tree, that has a worker (a
 * `workerProvider` or a `workerExecutor`) and no `maxWallClockMs` of its own: 30 minutes, the clock the
 * agent harness gives its society profile. `runSociety` raises it further when the plan needs more time at
 * `termination.perSubtaskMs` (see `defaultSocietyWorkerWallClockMs`). `omega chat`'s fixed-society turn uses
 * it as its total when the caller sets none.
 */
export const DEFAULT_SOCIETY_WORKER_MAX_WALL_CLOCK_MS = 30 * 60_000;

/** The largest delay a Node timer accepts; a longer default would fire at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** What the default wall clock depends on: the options `runSociety` (or a tree's runtime options) was given. */
export interface SocietyWallClockDefaultInput {
  readonly assignmentPolicy?: string;
  readonly debateFanOut?: number;
  readonly debateRounds?: number;
  /** How many candidates the society can form from: a debate never seats more members than this. */
  readonly candidateCount: number;
  /** True when a `workerProvider` or a `workerExecutor` is set: members do real work, not placeholders. */
  readonly hasWorker?: boolean;
}

/**
 * The default `termination.maxWallClockMs` when the caller sets none, before the plan is known.
 *
 * Without a worker it is {@link DEFAULT_SOCIETY_MAX_WALL_CLOCK_MS} for one member call per subtask. Under
 * `assignmentPolicy: "debate"` a subtask makes `debaters x debateRounds` member calls one after another,
 * where `debaters` is `debateFanOut` capped at the candidate count, so that default scales by that factor
 * (a 2x2 debate gets 240 s). With a worker it is the larger of that and
 * {@link DEFAULT_SOCIETY_WORKER_MAX_WALL_CLOCK_MS}: a 60 s total could never give one member the documented
 * 180 s `perSubtaskMs`. An explicit `maxWallClockMs` is never changed.
 */
export function defaultSocietyMaxWallClockMs(input: SocietyWallClockDefaultInput): number {
  const perCall = defaultPlaceholderWallClockMs(input);
  return input.hasWorker === true ? Math.max(perCall, DEFAULT_SOCIETY_WORKER_MAX_WALL_CLOCK_MS) : perCall;
}

function defaultPlaceholderWallClockMs(input: SocietyWallClockDefaultInput): number {
  if (input.assignmentPolicy !== "debate") return DEFAULT_SOCIETY_MAX_WALL_CLOCK_MS;
  const fanOut = input.debateFanOut ?? DEFAULT_SOCIETY_DEBATE_FAN_OUT;
  const rounds = input.debateRounds ?? DEFAULT_SOCIETY_DEBATE_ROUNDS;
  // Invalid values are refused by runSociety's own validation; never scale by them here.
  if (!Number.isSafeInteger(fanOut) || fanOut < 1 || !Number.isSafeInteger(rounds) || rounds < 1) {
    return DEFAULT_SOCIETY_MAX_WALL_CLOCK_MS;
  }
  const debaters = Math.max(1, Math.min(fanOut, input.candidateCount));
  return Math.min(MAX_TIMER_MS, DEFAULT_SOCIETY_MAX_WALL_CLOCK_MS * debaters * rounds);
}

/** What the plan-aware default needs once the plan is known, just before the first dispatch. */
export interface SocietyWorkerWallClockInput {
  /** The default before the plan was known (`defaultSocietyMaxWallClockMs` with `hasWorker: true`). */
  readonly baseMs: number;
  /** Milliseconds the run spent before its first dispatch (formation, planning, plan review). */
  readonly elapsedBeforeDispatchMs: number;
  /** The plan's waves of subtask ids. */
  readonly waves: readonly (readonly string[])[];
  readonly maxConcurrentSubtasks: number;
  readonly perSubtaskMs: number;
  /** The peer review rounds of each subtask, each bounded by one peer wait (they run inside the lane, so this errs long). */
  readonly maxPeerRounds: number;
  readonly peerWaitMs: number;
  readonly maxRounds: number;
  readonly maxSubtaskRuns: number;
}

/**
 * The default whole-run wall clock of a society with a worker, once its plan is known: the larger of
 * `baseMs` and the time the plan needs when every subtask uses its whole `perSubtaskMs`. That time is what
 * the run spent before its first dispatch, plus, for each sequential slot, `perSubtaskMs` and
 * `maxPeerRounds` peer waits. A wave of `n` subtasks takes `ceil(n / maxConcurrentSubtasks)` slots; only
 * the first `maxRounds` waves count, and at most `maxSubtaskRuns` slots in all, since the run never
 * dispatches more. The result is capped at the largest timer delay (2147483647 ms). So a default clock
 * never cuts a planned subtask's `perSubtaskMs`; a re-delegated second attempt is not counted.
 */
export function defaultSocietyWorkerWallClockMs(input: SocietyWorkerWallClockInput): number {
  const concurrency = Math.max(1, input.maxConcurrentSubtasks);
  const slots = Math.min(
    Math.max(0, input.maxSubtaskRuns),
    input.waves.slice(0, Math.max(0, input.maxRounds))
      .reduce((total, wave) => total + Math.ceil(wave.length / concurrency), 0)
  );
  const slotMs = input.perSubtaskMs + Math.max(0, input.maxPeerRounds) * input.peerWaitMs;
  const planMs = Math.max(0, input.elapsedBeforeDispatchMs) + slots * slotMs;
  return Math.min(MAX_TIMER_MS, Math.max(input.baseMs, planMs));
}

/** Why a society run, or a society tree, stopped on a default limit rather than one the caller set. */
export interface SocietyTerminationDiagnostic {
  /** Always `termination-default`: a default limit, not one the caller set, ended the run. */
  readonly code: "termination-default";
  /** The limit that ended it. */
  readonly guard: "maxWallClockMs";
  /** Its value, in milliseconds. */
  readonly limitMs: number;
  /** What happened and what to set, in one sentence. */
  readonly message: string;
}

/** The diagnostic for a default `maxWallClockMs` of `limitMs` that ended a run. */
export function societyWallClockDefaultDiagnostic(limitMs: number, setting: string): SocietyTerminationDiagnostic {
  return {
    code: "termination-default",
    guard: "maxWallClockMs",
    limitMs,
    message: `the default wall clock (maxWallClockMs ${limitMs}) ended the run; set ${setting} to give it more time`,
  };
}
