/**
 * The exit-code contract for `omega worker`.
 *
 * A worker that drains a run which FAILS has not succeeded, and a scheduler (cron, systemd,
 * Kubernetes Job, CI step) reads the process exit code, not the JSON body. The command used to
 * return 0 whenever it dispatched anything at all, so a failed job looked like a successful
 * command unless the caller parsed the receipt (OMEGA-QA-013).
 *
 * The codes are part of the command's documented surface; `workerExitCodeHelp()` is what the CLI
 * help prints, so the contract and the documentation cannot drift.
 */

/** Every drained run finished; nothing failed. */
export const WORKER_EXIT_OK = 0;
/** Nothing was available to drain and the caller asked for that to be an error (`--fail-on-idle`). */
export const WORKER_EXIT_IDLE = 1;
/** At least one drained run ended with status `failed`, or a queued run waits for a provider this worker lacks. */
export const WORKER_EXIT_RUN_FAILED = 2;

/** The one field of a drained run this decision depends on. */
export interface DrainedRun {
  readonly id?: unknown;
  readonly status?: unknown;
  readonly error?: unknown;
}

export interface WorkerExitVerdict {
  readonly code: number;
  /** Ids of the runs that ended `failed` — empty unless `code` is WORKER_EXIT_RUN_FAILED. */
  readonly failedRunIds: readonly string[]; /** Ids of the runs left queued for want of a provider; absent when there are none. */ readonly waitingRunIds?: readonly string[];
  /** A one-line human reason, safe to print next to the receipt. */
  readonly reason: string;
}

function runId(run: DrainedRun, index: number): string {
  return typeof run.id === "string" && run.id.length > 0 ? run.id : `run[${index}]`;
}

/**
 * Decide the process exit code from what the worker actually drained.
 *
 * A failed run outranks idleness: if the worker both drained a failure and was asked to fail on
 * idle, the failure is the more specific truth and wins. A run left queued because this worker has no provider for its
 * model gives the same code as a failed one: the caller's work is not done.
 */
export function workerExitVerdict(input: {
  readonly runs: readonly DrainedRun[];
  readonly dispatched: number;
  readonly failOnIdle: boolean; readonly waitingRunIds?: readonly string[];
}): WorkerExitVerdict {
  const failedRunIds = input.runs
    .map((run, index) => (run.status === "failed" ? runId(run, index) : undefined))
    .filter((value): value is string => value !== undefined);
  const waitingRunIds = input.waitingRunIds ?? [], count = waitingRunIds.length;
  const waiting = count === 0 ? undefined : `${count} queued run${count === 1 ? " waits" : "s wait"} for a worker with a provider for ${count === 1 ? "its" : "their"} model: ${waitingRunIds.join(", ")}`;

  if (failedRunIds.length > 0 || waiting !== undefined) {
    const failed = failedRunIds.length === 0 ? undefined
      : `${failedRunIds.length} drained run${failedRunIds.length === 1 ? "" : "s"} failed: ${failedRunIds.join(", ")}`;
    return {
      code: WORKER_EXIT_RUN_FAILED,
      failedRunIds, ...(waiting === undefined ? {} : { waitingRunIds }),
      reason: [failed, waiting].filter((part) => part !== undefined).join("; ")
    };
  }
  if (input.dispatched === 0 && input.failOnIdle) {
    return { code: WORKER_EXIT_IDLE, failedRunIds: [], reason: "No run was available to drain (--fail-on-idle)." };
  }
  return {
    code: WORKER_EXIT_OK,
    failedRunIds: [],
    reason:
      input.dispatched === 0
        ? "No run was available to drain."
        : `Drained ${input.dispatched} run${input.dispatched === 1 ? "" : "s"}; none failed.`
  };
}

/** The exit-code table the `worker` help prints. Single source for code and documentation. */
export function workerExitCodeHelp(): readonly string[] {
  return [
    "Exit codes:",
    `  ${WORKER_EXIT_OK}  every drained run finished; nothing failed (also the idle default)`,
    `  ${WORKER_EXIT_IDLE}  nothing was available to drain and --fail-on-idle was passed`,
    `  ${WORKER_EXIT_RUN_FAILED}  at least one drained run ended status=failed, or a queued run waits for a provider this worker lacks (ids in the receipt)`
  ];
}

/**
 * The stale threshold `omega worker` suggests for a run left `running`: three missed beats of the
 * controller's default 5,000 ms heartbeat, so the command it prints does not take a live run.
 */
export const WORKER_STALE_HINT_MS = 15_000;

/** The fields of a `running` record the hint reads. */
export interface RunningRunForHint {
  readonly id: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly metadata?: { readonly [key: string]: unknown };
}

/**
 * One line for a worker that drained nothing while the store holds a `running` run: names a run, its
 * worker, the time since its last heartbeat, and the `--recover-stale-after-ms` command that takes it
 * over. When runs are stale already, it names the first in `running` order (the store's `createdAt`
 * order, which recovery walks), so the command takes over the run the line names. Else it names the run
 * whose last heartbeat is oldest, the first to turn stale. Undefined when no run is `running` with a
 * valid `updatedAt` or `startedAt` (a run without either is not recoverable).
 *
 * `argv` is the worker's own arguments: the command keeps them and sets `--recover-stale-after-ms`
 * to `recoverStaleAfterMs` when the worker had one, else to {@link WORKER_STALE_HINT_MS}. It drops `--json`, so a
 * `--json` receipt carries the same command a text receipt prints.
 */
export function staleRunningHint(input: StaleRunningInput): string | undefined {
  return staleRunningReport(input)?.hint;
}

export interface StaleRunningInput {
  readonly running: readonly RunningRunForHint[];
  readonly nowMs: number;
  readonly argv: readonly string[];
  readonly recoverStaleAfterMs?: number;
  /** The worker ran with `--fail-on-idle`: the cause keeps that flag, as the plain idle reason does. */
  readonly failOnIdle?: boolean;
  /** The command for a run this worker cannot serve, from the arguments the command would have; undefined keeps the default. */
  readonly commandFor?: (runId: string, argv: readonly string[]) => string | undefined;
}

/** Some `running` run is past the threshold: the printed command takes one over. */
export const WORKER_STALE_RUNNING_RUNS = "WORKER_STALE_RUNNING_RUNS";
/** Runs are `running` but none is past the threshold: `waitMs` says when the command applies. */
export const WORKER_RUNNING_RUNS_NOT_STALE = "WORKER_RUNNING_RUNS_NOT_STALE";

/**
 * What an idle worker reports when the store holds `running` runs: a stable `code`, a one-sentence
 * `cause` (the exit reason line, with the count), a one-sentence `next` (the command), and the data
 * behind them. `hint` is the per-run line {@link staleRunningHint} returns.
 */
export interface StaleRunningReport {
  readonly code: typeof WORKER_STALE_RUNNING_RUNS | typeof WORKER_RUNNING_RUNS_NOT_STALE;
  readonly cause: string;
  readonly next: string;
  /** Runs `running` with a valid `updatedAt` or `startedAt`. */
  readonly running: number;
  /** Of those, the runs whose last heartbeat is `recoverStaleAfterMs` old or more. */
  readonly stale: number;
  /** The run the hint names and the command takes over first. */
  readonly runId: string;
  readonly recoverStaleAfterMs: number;
  /** The wait before that run turns stale; 0 when it is stale already. */
  readonly waitMs: number;
  readonly command: string;
  readonly hint: string;
}

/** The same choice of run and command as {@link staleRunningHint}, with the counts and an envelope. */
export function staleRunningReport(input: StaleRunningInput): StaleRunningReport | undefined {
  const timed = input.running
    .map((record) => ({ record, at: lastHeartbeatMs(record) }))
    .filter((entry): entry is { record: RunningRunForHint; at: number } => entry.at !== undefined);
  const thresholdMs = input.recoverStaleAfterMs ?? WORKER_STALE_HINT_MS;
  const oldest = timed.find((entry) => input.nowMs - entry.at >= thresholdMs) ?? [...timed].sort((a, b) => a.at - b.at)[0];
  if (oldest === undefined) return undefined;
  const ageMs = Math.max(0, input.nowMs - oldest.at);
  const assigned = oldest.record.metadata?.["assignedWorkerId"];
  const owner = typeof assigned === "string" && assigned.length > 0 ? `worker ${assigned}` : "no worker recorded";
  const others = timed.length - 1;
  const count = others > 0 ? ` (${others} other run${others === 1 ? " is" : "s are"} running.)` : "";
  const argv = [...withoutFlag(input.argv, "--recover-stale-after-ms").filter((arg) => arg !== "--json"), "--recover-stale-after-ms", String(thresholdMs)];
  const command = input.commandFor?.(oldest.record.id, argv) ?? `omega worker ${argv.map(shellWord).join(" ")}`;
  const head = `Run ${oldest.record.id} is still running (${owner}); its last heartbeat was ${duration(ageMs, Math.floor)} ago`;
  const isStale = ageMs >= thresholdMs;
  const waitMs = isStale ? 0 : thresholdMs - ageMs;
  const stale = timed.filter((entry) => input.nowMs - entry.at >= thresholdMs).length;
  const age = duration(ageMs, Math.floor);
  const counted =
    timed.length === 1
      ? isStale ? `1 run is running with no heartbeat for ${age}.` : `1 run is running; its last heartbeat was ${age} ago.`
      : stale > 0
        ? `${timed.length} runs are running, ${stale} with no heartbeat for ${duration(thresholdMs, Math.floor)} or more.`
        : `${timed.length} runs are running; the oldest heartbeat was ${age} ago.`;
  const next = isStale
    ? `To take it over, run: ${command}`
    : `If that worker is dead, run this in ${duration(waitMs, Math.ceil)} to take it over: ${command}`;
  return {
    code: isStale ? WORKER_STALE_RUNNING_RUNS : WORKER_RUNNING_RUNS_NOT_STALE,
    cause: `No queued run to drain${input.failOnIdle === true ? " (--fail-on-idle)" : ""}; ${counted}`,
    next,
    running: timed.length,
    stale,
    runId: oldest.record.id,
    recoverStaleAfterMs: thresholdMs,
    waitMs,
    command,
    hint: isStale ? `${head}, so its worker looks dead.${count} ${next}` : `${head}.${count} ${next}`
  };
}

/** The `exit.stale` block of `omega worker --json`: the `{ code, cause, next }` envelope and its data, without the text hint. */
export function workerStaleJson(report: StaleRunningReport): Omit<StaleRunningReport, "hint"> {
  const { code, cause, next, running, stale, runId, recoverStaleAfterMs, waitMs, command } = report;
  return { code, cause, next, running, stale, runId, recoverStaleAfterMs, waitMs, command };
}

/** The latest valid `updatedAt` or `startedAt`: the time stale recovery measures from. */
function lastHeartbeatMs(record: RunningRunForHint): number | undefined {
  const updatedAt = Date.parse(record.updatedAt);
  const startedAt = Date.parse(record.startedAt ?? "");
  const at = Number.isFinite(updatedAt) && (!Number.isFinite(startedAt) || updatedAt > startedAt) ? updatedAt : startedAt;
  return Number.isFinite(at) ? at : undefined;
}

function duration(ms: number, round: (value: number) => number): string {
  const seconds = round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

export function withoutFlag(argv: readonly string[], flag: string): string[] {
  const kept: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === flag) {
      index += 1;
      continue;
    }
    kept.push(arg);
  }
  return kept;
}

export function shellWord(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
