import type { JsonObject, JsonValue } from "@omega/core";

export type DelegatedWorkLaneExecutor = "delegated_work_mailbox" | "native_code_worker";

export interface DelegatedWorkDispatchRunWorkerJob {
  readonly workerId: string;
  readonly deliveryCount: number;
  readonly runArgs: readonly string[];
  readonly executor: DelegatedWorkLaneExecutor;
  readonly workerAdapterRecordId?: string;
}

export interface DelegatedWorkWorkerPoolJob {
  readonly workerId: string;
  readonly runArgs: readonly string[];
  readonly attempt: number;
  readonly executor: DelegatedWorkLaneExecutor;
  readonly adapterId?: string;
  readonly adapterRecordId?: string;
  readonly workerRuntimeAdmissionRecordId?: string;
  readonly workerRuntimeAdmissionId?: string;
  readonly workerRuntimeId?: string;
  readonly workerRuntimeEvalId?: string;
  readonly workerRuntimeAdmissionSelection?: "auto" | "explicit";
}

interface DelegatedWorkLaneJob {
  readonly workerId: string;
  readonly runArgs: readonly string[];
  readonly executor: DelegatedWorkLaneExecutor;
}

interface DelegatedWorkLaneRunOptions<TJob extends DelegatedWorkLaneJob> {
  readonly concurrency: number;
  readonly continueOnFailure: boolean;
  /** Calls `onDeliveryFailed` for each failed delivery: does the failure stop the next job, and does it last when a retry succeeds, and was the worker's own work delivered all the same? */
  readonly executeJob: (job: TJob, onDeliveryFailed: (failure: { readonly stops: boolean; readonly lasts: boolean; readonly delivered: boolean }) => void) => Promise<number>;
  readonly toWorkerRun: (job: TJob, exitCode: number) => JsonObject;
}

export interface DelegatedWorkLaneRunResult {
  readonly workerRuns: readonly JsonObject[];
  readonly failure: boolean; /** The workers with a failure that no retry makes up for. */ readonly lastingFailures: readonly string[];
  /** The workers that failed themselves. One that delivered its work with only an event or an answer missing is not among them. */
  readonly failedWorkers: readonly string[];
}

export async function runDelegatedWorkDispatchRunWorkerJobs(
  jobs: readonly DelegatedWorkDispatchRunWorkerJob[],
  options: Omit<DelegatedWorkLaneRunOptions<DelegatedWorkDispatchRunWorkerJob>, "toWorkerRun">
): Promise<DelegatedWorkLaneRunResult> {
  return runBoundedDelegatedWorkLaneJobs(jobs, {
    ...options,
    toWorkerRun: (job, exitCode) => cleanLaneJson({
      workerId: job.workerId,
      deliveryCount: job.deliveryCount,
      executor: job.executor,
      exitCode,
      workerAdapterRecordId: job.workerAdapterRecordId
    })
  });
}

export async function runDelegatedWorkWorkerPoolJobs(
  jobs: readonly DelegatedWorkWorkerPoolJob[],
  options: Omit<DelegatedWorkLaneRunOptions<DelegatedWorkWorkerPoolJob>, "toWorkerRun">
): Promise<DelegatedWorkLaneRunResult> {
  return runBoundedDelegatedWorkLaneJobs(jobs, {
    ...options,
    toWorkerRun: (job, exitCode) => cleanLaneJson({
      workerId: job.workerId,
      attempt: job.attempt,
      executor: job.executor,
      exitCode,
      adapterId: job.adapterId,
      adapterRecordId: job.adapterRecordId,
      workerRuntimeAdmissionRecordId: job.workerRuntimeAdmissionRecordId,
      workerRuntimeAdmissionId: job.workerRuntimeAdmissionId,
      workerRuntimeId: job.workerRuntimeId,
      workerRuntimeEvalId: job.workerRuntimeEvalId,
      workerRuntimeAdmissionSelection: job.workerRuntimeAdmissionSelection
    })
  });
}

async function runBoundedDelegatedWorkLaneJobs<TJob extends DelegatedWorkLaneJob>(
  jobs: readonly TJob[],
  options: DelegatedWorkLaneRunOptions<TJob>
): Promise<DelegatedWorkLaneRunResult> {
  if (jobs.length === 0) {
    return { workerRuns: [], failure: false, lastingFailures: [], failedWorkers: [] };
  }
  const workerRuns: JsonObject[] = new Array<JsonObject>(jobs.length);
  let nextIndex = 0; const lastingFailures: string[] = [], failedWorkers: string[] = [];
  let failure = false;
  let stop = false;

  async function runLane(): Promise<void> {
    while (true) {
      if (stop && !options.continueOnFailure) {
        return;
      }
      const index = nextIndex;
      nextIndex += 1;
      if (index >= jobs.length) {
        return;
      }
      const rawJob = jobs[index]!;
      const job = { ...rawJob, runArgs: propagateApexToWorkerArgs(rawJob.runArgs) };
      // A worker whose run throws (a crash, a corrupt mailbox) is a failed run with its error, not the end of
      // the whole dispatch: the other lanes' runs are kept and the failure policy decides what runs next.
      let exitCode: number;
      let error: string | undefined;
      let goOn = false, delivered: boolean | undefined;
      try {
        exitCode = await options.executeJob(job, ({ stops, lasts, delivered: workDelivered }) => {
          goOn = !stops; delivered = workDelivered && delivered !== false; if (lasts) lastingFailures.push(job.workerId);
        });
      } catch (caught) {
        exitCode = 1; goOn = false; delivered = false;
        error = maskCaughtErrorText(caught, caught instanceof Error ? caught.message : String(caught));
      }
      const workerRun = options.toWorkerRun(job, exitCode);
      workerRuns[index] = error === undefined ? workerRun : { ...workerRun, error };
      if (exitCode !== 0) {
        failure = true;
        if (delivered !== true) failedWorkers.push(job.workerId);
        if (!goOn) stop = true;
      }
    }
  }

  const laneCount = Math.min(Math.max(1, options.concurrency), jobs.length);
  await Promise.all(Array.from({ length: laneCount }, () => runLane()));
  return {
    workerRuns: workerRuns.filter((workerRun): workerRun is JsonObject => workerRun !== undefined),
    failure, lastingFailures, failedWorkers
  };
}

/** The run then ends with 0, so nothing else says that a stop kept a worker from its work. */
export function warnOfWorkersNotRun(command: string, workerIds: readonly string[], ran: { has(workerId: string): boolean }): void {
  const left = [...new Set(workerIds)].filter((workerId) => !ran.has(workerId));
  if (left.length === 0) return;
  process.stderr.write(`omega delegated-work ${command}: stopped before ${left.length === 1 ? "this worker" : "these workers"} ran, so the work is still queued: ${left.map((workerId) => maskForDisplay(workerId)).join(", ")}\n`);
}

function cleanLaneJson(value: Record<string, unknown>): JsonObject {
  const result: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      result[key] = item as JsonValue;
    }
  }
  return result as JsonObject;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskForDisplay } from "./environment-variable-name.js";

/**
 * Propagate `--apex` into delegated worker lane `runArgs` whenever Omega-Apex mode is active in the parent
 * environment (`OMEGA_APEX_FALSIFIER=1` or `OMEGA_APEX=1`), so every delegated swarm worker adversarially
 * verifies its own diff before reporting done.
 */
export function propagateApexToWorkerArgs(
  runArgs: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  const apexActive =
    (Object.hasOwn(env, "OMEGA_APEX_FALSIFIER") && env.OMEGA_APEX_FALSIFIER === "1")
    || (Object.hasOwn(env, "OMEGA_APEX") && env.OMEGA_APEX === "1");
  if (!apexActive || runArgs.includes("--apex")) return runArgs;
  return [...runArgs, "--apex"];
}

/**
 * Check a delegated worker unified diff against active file-region leases before merging its worktree output.
 */
export function verifyDelegatedLaneDiffWithLeases(
  leaseRuntime: Pick<SocietyRegionLeaseRuntime, "verifyUnifiedDiffBeforeMerge">,
  workerId: string,
  unifiedDiff: string,
): DiffBoundaryCheckResult {
  return leaseRuntime.verifyUnifiedDiffBeforeMerge(workerId, unifiedDiff);
}

import type { DiffBoundaryCheckResult, SocietyRegionLeaseRuntime } from "@omega/core";
