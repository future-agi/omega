/**
 * A scheduled worker that re-judges releases against their online observations and, when allowed,
 * promotes the ones that pass.
 *
 * Each schedule names the releases to check (by agent, environment and status), the online eval policy,
 * how often to run, and a promotion gate: `observe` only records windows, `gate` reports releases as
 * ready, and `auto_promote` writes a promoted release to the release registry.
 * `omega release online-eval-worker` drives it. Nothing here starts a timer: each call runs at most one
 * cycle.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso } from "./id.js";
import { withFileStoreLock } from "./file-store-lock.js";
import {
  evaluateAgentReleaseOnlineEvalWindow,
  type AgentOnlineEvalObservation,
  type AgentOnlineEvalPolicy,
  type AgentReleaseOnlineEvalWindow
} from "./online-evals.js";
import {
  createAgentReleaseRecordWithOnlineEvalWindow,
  createPromotedAgentReleaseRecord,
  type AgentReleaseEnvironment,
  type AgentReleaseRecord,
  type AgentReleaseRegistry,
  type AgentReleaseStatus
} from "./releases.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * The outcome of one worker cycle: `promoted` when a release was promoted; `promotion_blocked` when a
 * gate blocked one; `attention_required` when a window failed; `completed` otherwise; `failed` when the
 * cycle threw; `skipped` when it was not due.
 */
export type AgentReleaseOnlineEvalWorkerRunStatus =
  | "completed"
  | "attention_required"
  | "promotion_blocked"
  | "promoted"
  | "failed"
  | "skipped";

/**
 * What a schedule's promotion gate does: `observe` (only record windows), `gate` (report ready or
 * blocked) or `auto_promote` (promote a passing release through the release registry).
 */
export type AgentReleaseOnlineEvalPromotionMode = "observe" | "gate" | "auto_promote";
/** The gate's decision for one release. */
export type AgentReleaseOnlineEvalPromotionDecisionStatus =
  | "not_requested"
  | "ready"
  | "blocked"
  | "promoted"
  | "already_promoted"
  | "not_ready";

/** How a schedule may promote releases that pass their online eval window. */
export interface AgentReleaseOnlineEvalPromotionGate {
  /** Gate id, recorded on the release metadata. */
  readonly id?: string | undefined;
  /**
   * What the gate does.
   *
   * @default "observe"
   */
  readonly mode?: AgentReleaseOnlineEvalPromotionMode | undefined;
  /** Environment to promote into. Defaults to the promotion's own default. */
  readonly targetEnvironment?: AgentReleaseEnvironment | undefined;
  /**
   * Recorded as the promoter.
   *
   * @default "online-eval-worker"
   */
  readonly promotedBy?: string | undefined;
  /** Recorded promotion reason. */
  readonly reason?: string | undefined;
  /**
   * Attach the window to the release record (and save it, when a release registry is given) before
   * deciding.
   *
   * @default true
   */
  readonly attachWindowEvidence?: boolean | undefined;
  /** Merged into the promotion's metadata. */
  readonly metadata?: JsonObject | undefined;
}

/** One scheduled online eval job. */
export interface AgentReleaseOnlineEvalWorkerSchedule {
  /** Schedule id. Past runs are looked up by it. */
  readonly id: string;
  /** Time between runs. The next run is due this long after the last one started. */
  readonly intervalMs: number;
  /** Only check releases of this agent. */
  readonly agentId?: string | undefined;
  /** Only check releases in this environment. */
  readonly environment?: AgentReleaseEnvironment | undefined;
  /**
   * Only check releases in these statuses.
   *
   * @default ["ready", "promoted"]
   */
  readonly statuses?: readonly AgentReleaseStatus[] | undefined;
  /** Check at most this many releases, in the order given. */
  readonly maxReleases?: number | undefined;
  /** The online eval policy for every window. */
  readonly policy?: AgentOnlineEvalPolicy | undefined;
  /** Tags added to every observation before judging, so a policy's `requiredTags` can match them. */
  readonly tags?: readonly string[] | undefined;
  /** The promotion gate. Without one, the worker only observes. */
  readonly promotionGate?: AgentReleaseOnlineEvalPromotionGate | undefined;
  /** Free-form JSON. */
  readonly metadata?: JsonObject | undefined;
}

/** Whether a schedule is due to run, from its last recorded run. */
export interface AgentReleaseOnlineEvalWorkerDueState {
  /** The schedule. */
  readonly scheduleId: string;
  /** Whether a run is due now. */
  readonly due: boolean;
  /**
   * `first_run` when there is no previous run, `scheduled` when the next run time has passed, `not_due`
   * otherwise.
   */
  readonly reason: "first_run" | "scheduled" | "not_due";
  /** The time checked. */
  readonly now: string;
  /** The last recorded run. */
  readonly lastRunId?: string | undefined;
  /** When it started. */
  readonly lastRunAt?: string | undefined;
  /** When the next run is due. */
  readonly nextRunAt?: string | undefined;
  /** Attempt number for the next run. */
  readonly nextAttempt: number;
  /** One-sentence explanation. */
  readonly summary: string;
}

/** What the promotion gate decided for one release. */
export interface AgentReleaseOnlineEvalPromotionDecision {
  /** Decision id. */
  readonly id: string;
  /** The release. */
  readonly releaseId: string;
  /** The decision. */
  readonly status: AgentReleaseOnlineEvalPromotionDecisionStatus;
  /** The window it was based on. */
  readonly windowId: string;
  /** The new promoted release, when one was created. */
  readonly promotedReleaseId?: string | undefined;
  /** Why promotion was blocked: a failed window, or a release that is not `ready` or `promoted`. */
  readonly blockers: readonly string[];
  /** One-sentence explanation. */
  readonly summary: string;
  /** Free-form JSON. */
  readonly metadata?: JsonObject | undefined;
}

/** The record of one worker cycle. */
export interface AgentReleaseOnlineEvalWorkerRunRecord {
  /** Run id, derived from its fingerprint. */
  readonly id: string;
  /** The schedule. */
  readonly scheduleId: string;
  /** The outcome. */
  readonly status: AgentReleaseOnlineEvalWorkerRunStatus;
  /** ISO-8601 start time: the cycle's `now`. */
  readonly startedAt: string;
  /** Equal to `startedAt`; the duration is in `durationMs`. */
  readonly completedAt: string;
  /** Wall-clock duration of the cycle. */
  readonly durationMs: number;
  /** Attempt number. */
  readonly attempt: number;
  /** `startedAt` plus the schedule's `intervalMs`. */
  readonly nextRunAt: string;
  /** The due state the cycle started from. */
  readonly due: AgentReleaseOnlineEvalWorkerDueState;
  /** One online eval window per release checked. */
  readonly windows: readonly AgentReleaseOnlineEvalWindow[];
  /** One decision per release checked. */
  readonly promotionDecisions: readonly AgentReleaseOnlineEvalPromotionDecision[];
  /** SHA-256 over the run's identity and outcome. */
  readonly fingerprint: string;
  /** Counts of windows by status, observations, decisions and promotions. */
  readonly summary: JsonObject;
  /** The error message, for a `failed` cycle. */
  readonly error?: string | undefined;
}

/** Filter for listing worker runs. Every field that is set must match. */
export interface AgentReleaseOnlineEvalWorkerRunFilter {
  /** Keep runs of this schedule. */
  readonly scheduleId?: string | undefined;
  /** Keep runs with this outcome. */
  readonly status?: AgentReleaseOnlineEvalWorkerRunStatus | undefined;
  /** Keep only the most recent this-many runs. */
  readonly limit?: number | undefined;
}

/** Stores worker run records, so later cycles know when the last run happened. */
export interface AgentReleaseOnlineEvalWorkerRunStore {
  /** Stores a run record and returns it. */
  recordRun(record: AgentReleaseOnlineEvalWorkerRunRecord): Promise<AgentReleaseOnlineEvalWorkerRunRecord>;
  /** Returns a run record by id. */
  getRun(id: string): Promise<AgentReleaseOnlineEvalWorkerRunRecord | undefined>;
  /** Lists run records that match the filter. */
  listRuns(filter?: AgentReleaseOnlineEvalWorkerRunFilter): Promise<AgentReleaseOnlineEvalWorkerRunRecord[]>;
}

/** Input to `runAgentReleaseOnlineEvalWorkerCycle`. */
export interface AgentReleaseOnlineEvalWorkerCycleOptions {
  /** The schedule to run. */
  readonly schedule: AgentReleaseOnlineEvalWorkerSchedule;
  /** Candidate releases; the schedule's filters choose among them. */
  readonly releases: readonly AgentReleaseRecord[];
  /** Online observations to judge the releases against. */
  readonly observations: readonly AgentOnlineEvalObservation[];
  /** The cycle's time. Defaults to now. */
  readonly now?: string | undefined;
  /** Run even when the schedule is not due. */
  readonly force?: boolean | undefined;
  /** Past runs of the schedule. When absent, they are read from `runStore`. */
  readonly previousRuns?: readonly AgentReleaseOnlineEvalWorkerRunRecord[] | undefined;
  /** Where to read past runs and record this one. */
  readonly runStore?: AgentReleaseOnlineEvalWorkerRunStore | undefined;
  /** Release registry. Needed for `auto_promote`, and for saving window evidence onto releases. */
  readonly releaseStore?: AgentReleaseRegistry | undefined;
  /** Also record a `skipped` run when the schedule is not due. */
  readonly recordSkippedRuns?: boolean | undefined;
}

/** A worker run store kept in memory for the life of the process. */
export class InMemoryAgentReleaseOnlineEvalWorkerRunStore implements AgentReleaseOnlineEvalWorkerRunStore {
  private readonly runs = new Map<string, AgentReleaseOnlineEvalWorkerRunRecord>();

  async recordRun(record: AgentReleaseOnlineEvalWorkerRunRecord): Promise<AgentReleaseOnlineEvalWorkerRunRecord> {
    this.runs.set(record.id, record);
    return record;
  }

  async getRun(id: string): Promise<AgentReleaseOnlineEvalWorkerRunRecord | undefined> {
    return this.runs.get(id);
  }

  async listRuns(filter: AgentReleaseOnlineEvalWorkerRunFilter = {}): Promise<AgentReleaseOnlineEvalWorkerRunRecord[]> {
    return filterOnlineEvalWorkerRuns(Array.from(this.runs.values()), filter);
  }
}

/**
 * A worker run store kept in one JSON file, read fresh on each operation and rewritten atomically
 * under a file lock on each record.
 */
export class FileAgentReleaseOnlineEvalWorkerRunStore implements AgentReleaseOnlineEvalWorkerRunStore {
  /**
   * @param filePath - The JSON file. It and its parent directories are created on the first write.
   */
  constructor(private readonly filePath: string) {}

  async recordRun(record: AgentReleaseOnlineEvalWorkerRunRecord): Promise<AgentReleaseOnlineEvalWorkerRunRecord> {
    return withFileStoreLock(this.filePath, "online eval worker run store", async () => {
      const runs = await this.readRuns();
      runs.set(record.id, record);
      await this.save(runs);
      return record;
    });
  }

  async getRun(id: string): Promise<AgentReleaseOnlineEvalWorkerRunRecord | undefined> {
    const runs = await this.readRuns();
    return runs.get(id);
  }

  async listRuns(filter: AgentReleaseOnlineEvalWorkerRunFilter = {}): Promise<AgentReleaseOnlineEvalWorkerRunRecord[]> {
    const runs = await this.readRuns();
    return filterOnlineEvalWorkerRuns(Array.from(runs.values()), filter);
  }

  // Each read owns its map; unlocked readers cannot replace a locked writer's state.
  // Writers re-read under the file lock to merge records committed by other instances.
  private async readRuns(): Promise<Map<string, AgentReleaseOnlineEvalWorkerRunRecord>> {
    const records = new Map<string, AgentReleaseOnlineEvalWorkerRunRecord>();
    try {
      const parsed = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const runs = isJsonObject(parsed) && Array.isArray(parsed.runs)
        ? parsed.runs
        : Array.isArray(parsed) ? parsed : [];
      for (const run of runs) {
        if (isOnlineEvalWorkerRunRecord(run)) {
          records.set(run.id, run);
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async save(records: ReadonlyMap<string, AgentReleaseOnlineEvalWorkerRunRecord>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const runs = Array.from(records.values()).sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, runs }, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

/**
 * Works out whether a schedule is due, from its most recent run.
 *
 * @param schedule - The schedule.
 * @param previousRuns - Past runs; only this schedule's are considered.
 * @param now - The time to check, as ISO-8601. Defaults to now.
 * @returns The due state.
 */
export function onlineEvalWorkerDueState(
  schedule: AgentReleaseOnlineEvalWorkerSchedule,
  previousRuns: readonly AgentReleaseOnlineEvalWorkerRunRecord[] = [],
  now = nowIso()
): AgentReleaseOnlineEvalWorkerDueState {
  const lastRun = latestOnlineEvalWorkerRun(previousRuns, schedule.id);
  if (lastRun === undefined) {
    return {
      scheduleId: schedule.id,
      due: true,
      reason: "first_run",
      now,
      nextAttempt: 1,
      summary: `Online eval worker ${schedule.id} is due because it has no recorded runs.`
    };
  }
  if (now >= lastRun.nextRunAt) {
    return {
      scheduleId: schedule.id,
      due: true,
      reason: "scheduled",
      now,
      lastRunId: lastRun.id,
      lastRunAt: lastRun.startedAt,
      nextRunAt: lastRun.nextRunAt,
      nextAttempt: 1,
      summary: `Online eval worker ${schedule.id} is due on schedule.`
    };
  }
  return {
    scheduleId: schedule.id,
    due: false,
    reason: "not_due",
    now,
    lastRunId: lastRun.id,
    lastRunAt: lastRun.startedAt,
    nextRunAt: lastRun.nextRunAt,
    nextAttempt: 1,
    summary: `Online eval worker ${schedule.id} is not due until ${lastRun.nextRunAt}.`
  };
}

/**
 * Runs one cycle of a schedule: when due (or forced), judges each selected release against the
 * observations, applies the promotion gate, and records the run.
 *
 * A cycle that throws is recorded and returned with status `failed`; it does not reject. A cycle that
 * is not due returns a `skipped` record, stored only with `recordSkippedRuns`.
 *
 * @param options - The schedule, releases, observations and stores.
 * @returns The run record.
 */
export async function runAgentReleaseOnlineEvalWorkerCycle(
  options: AgentReleaseOnlineEvalWorkerCycleOptions
): Promise<AgentReleaseOnlineEvalWorkerRunRecord> {
  const startedAt = options.now ?? nowIso();
  const startMs = Date.now();
  const previousRuns = options.previousRuns ?? await options.runStore?.listRuns({ scheduleId: options.schedule.id }) ?? [];
  const due = onlineEvalWorkerDueState(options.schedule, previousRuns, startedAt);
  if (!due.due && options.force !== true) {
    const skipped = onlineEvalWorkerRunRecord({
      schedule: options.schedule,
      status: "skipped",
      startedAt,
      completedAt: startedAt,
      durationMs: 0,
      attempt: due.nextAttempt,
      due,
      windows: [],
      promotionDecisions: [],
      summary: cleanObject({
        due: false,
        reason: due.reason,
        nextRunAt: due.nextRunAt
      })
    });
    if (options.recordSkippedRuns === true) {
      await options.runStore?.recordRun(skipped);
    }
    return skipped;
  }

  try {
    const releases = releasesForOnlineEvalSchedule(options.releases, options.schedule);
    const windows: AgentReleaseOnlineEvalWindow[] = [];
    const promotionDecisions: AgentReleaseOnlineEvalPromotionDecision[] = [];
    for (const release of releases) {
      const window = evaluateAgentReleaseOnlineEvalWindow(
        release,
        observationsWithScheduleTags(options.observations, options.schedule.tags),
        options.schedule.policy,
        { evaluatedAt: startedAt }
      );
      windows.push(window);
      promotionDecisions.push(await applyOnlineEvalPromotionGate({
        release,
        window,
        schedule: options.schedule,
        releaseStore: options.releaseStore
      }));
    }
    const status = onlineEvalWorkerRunStatus(windows, promotionDecisions);
    const completedAt = startedAt;
    const record = onlineEvalWorkerRunRecord({
      schedule: options.schedule,
      status,
      startedAt,
      completedAt,
      durationMs: Date.now() - startMs,
      attempt: due.nextAttempt,
      due,
      windows,
      promotionDecisions,
      summary: onlineEvalWorkerRunSummary(windows, promotionDecisions, status)
    });
    await options.runStore?.recordRun(record);
    return record;
  } catch (error) {
    const record = onlineEvalWorkerRunRecord({
      schedule: options.schedule,
      status: "failed",
      startedAt,
      completedAt: startedAt,
      durationMs: Date.now() - startMs,
      attempt: due.nextAttempt,
      due,
      windows: [],
      promotionDecisions: [],
      summary: cleanObject({
        status: "failed",
        error: maskedEventErrorText(errorMessage(error))
      }),
      error: maskedEventErrorText(errorMessage(error))
    });
    await options.runStore?.recordRun(record);
    return record;
  }
}

/**
 * @param record - A worker run.
 * @returns Its status, schedule times, a short line per window, the decisions and the error, as JSON.
 */
export function summarizeAgentReleaseOnlineEvalWorkerRun(record: AgentReleaseOnlineEvalWorkerRunRecord): JsonObject {
  return cleanObject({
    id: record.id,
    scheduleId: record.scheduleId,
    status: record.status,
    startedAt: record.startedAt,
    attempt: record.attempt,
    nextRunAt: record.nextRunAt,
    due: record.due,
    windows: record.windows.map((window) => cleanObject({
      id: window.id,
      releaseId: window.releaseId,
      status: window.status,
      evaluatedObservations: window.evaluatedObservations,
      passRate: window.passRate,
      averageScore: window.averageScore,
      failedFindings: window.findings.filter((finding) => finding.status === "failed").length
    })),
    promotionDecisions: record.promotionDecisions,
    summary: record.summary,
    error: record.error
  });
}

/**
 * @param record - A worker run.
 * @returns A few lines of text with the outcome and counts.
 */
export function formatAgentReleaseOnlineEvalWorkerRun(record: AgentReleaseOnlineEvalWorkerRunRecord): string {
  return [
    `Omega release online eval worker: ${record.status}`,
    `Schedule: ${record.scheduleId}`,
    `Attempt: ${record.attempt}`,
    `Next run: ${record.nextRunAt}`,
    `Windows: ${numberFromJson(record.summary, "windows")}`,
    `Failed windows: ${numberFromJson(record.summary, "failedWindows")}`,
    `Promotion decisions: ${record.promotionDecisions.length}`,
    `Promoted: ${numberFromJson(record.summary, "promoted")}`,
    `Blocked promotions: ${numberFromJson(record.summary, "blockedPromotions")}`,
    record.error !== undefined ? `Error: ${record.error}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
}

async function applyOnlineEvalPromotionGate(input: {
  readonly release: AgentReleaseRecord;
  readonly window: AgentReleaseOnlineEvalWindow;
  readonly schedule: AgentReleaseOnlineEvalWorkerSchedule;
  readonly releaseStore?: AgentReleaseRegistry | undefined;
}): Promise<AgentReleaseOnlineEvalPromotionDecision> {
  const gate = input.schedule.promotionGate;
  const mode = gate?.mode ?? "observe";
  if (mode === "observe") {
    return promotionDecision(input.release, input.window, "not_requested", [], "Online eval promotion gate is observing only.");
  }
  const attachWindow = gate?.attachWindowEvidence !== false;
  const gatedRelease = attachWindow
    ? createAgentReleaseRecordWithOnlineEvalWindow(input.release, input.window, {
      metadata: cleanObject({
        onlineEvalWorkerScheduleId: input.schedule.id,
        onlineEvalPromotionGateId: gate?.id
      })
    })
    : input.release;
  const savedRelease = attachWindow && input.releaseStore !== undefined
    ? await input.releaseStore.saveRelease(gatedRelease)
    : gatedRelease;
  const blockers = promotionBlockers(savedRelease, input.window);
  if (blockers.length > 0) {
    return promotionDecision(savedRelease, input.window, savedRelease.status === "ready" || savedRelease.status === "promoted" ? "blocked" : "not_ready", blockers, blockers.join(" "));
  }
  if (mode === "gate") {
    return promotionDecision(savedRelease, input.window, "ready", [], "Release passed the scheduled online eval promotion gate.");
  }
  if (savedRelease.status === "promoted") {
    return promotionDecision(savedRelease, input.window, "already_promoted", [], "Release already has promoted status.");
  }
  if (input.releaseStore === undefined) {
    return promotionDecision(savedRelease, input.window, "ready", [], "Release passed the online eval promotion gate; no release registry was provided for auto-promotion.");
  }
  const promotionInput: {
    environment?: AgentReleaseEnvironment;
    promotedBy?: string;
    reason?: string;
    metadata?: JsonObject;
  } = {
    promotedBy: gate?.promotedBy ?? "online-eval-worker",
    reason: gate?.reason ?? "Scheduled online eval promotion gate passed.",
    metadata: cleanObject({
      onlineEvalWorkerScheduleId: input.schedule.id,
      onlineEvalWindowId: input.window.id,
      onlineEvalPolicyId: input.window.policyId,
      ...(gate?.metadata ?? {})
    })
  };
  if (gate?.targetEnvironment !== undefined) {
    promotionInput.environment = gate.targetEnvironment;
  }
  const promoted = await input.releaseStore.saveRelease(createPromotedAgentReleaseRecord(savedRelease, promotionInput));
  return promotionDecision(savedRelease, input.window, "promoted", [], `Release promoted to ${promoted.environment} after scheduled online eval gate passed.`, promoted.id);
}

function promotionBlockers(release: AgentReleaseRecord, window: AgentReleaseOnlineEvalWindow): string[] {
  const blockers: string[] = [];
  if (window.status === "failed") {
    blockers.push(window.summary);
  }
  if (release.status !== "ready" && release.status !== "promoted") {
    blockers.push(`Release status is ${release.status}, not ready.`);
  }
  return blockers;
}

function promotionDecision(
  release: AgentReleaseRecord,
  window: AgentReleaseOnlineEvalWindow,
  status: AgentReleaseOnlineEvalPromotionDecisionStatus,
  blockers: readonly string[],
  summary: string,
  promotedReleaseId?: string
): AgentReleaseOnlineEvalPromotionDecision {
  return cleanObject({
    id: `online_eval_promotion_${stableFingerprint(cleanObject({
      releaseId: release.id,
      windowId: window.id,
      status,
      promotedReleaseId: promotedReleaseId ?? null
    })).slice(0, 16)}`,
    releaseId: release.id,
    status,
    windowId: window.id,
    promotedReleaseId,
    blockers: [...blockers],
    summary
  }) as unknown as AgentReleaseOnlineEvalPromotionDecision;
}

function onlineEvalWorkerRunStatus(
  windows: readonly AgentReleaseOnlineEvalWindow[],
  decisions: readonly AgentReleaseOnlineEvalPromotionDecision[]
): AgentReleaseOnlineEvalWorkerRunStatus {
  if (decisions.some((decision) => decision.status === "promoted")) {
    return "promoted";
  }
  if (decisions.some((decision) => decision.status === "blocked" || decision.status === "not_ready")) {
    return "promotion_blocked";
  }
  if (windows.some((window) => window.status === "failed")) {
    return "attention_required";
  }
  return "completed";
}

function releasesForOnlineEvalSchedule(
  releases: readonly AgentReleaseRecord[],
  schedule: AgentReleaseOnlineEvalWorkerSchedule
): AgentReleaseRecord[] {
  const statuses = schedule.statuses ?? ["ready", "promoted"];
  const filtered = releases.filter((release) => {
    if (schedule.agentId !== undefined && release.agentId !== schedule.agentId) {
      return false;
    }
    if (schedule.environment !== undefined && release.environment !== schedule.environment) {
      return false;
    }
    return statuses.includes(release.status);
  });
  const maxReleases = Math.max(1, Math.floor(schedule.maxReleases ?? (filtered.length || 1)));
  return filtered.slice(0, maxReleases);
}

function observationsWithScheduleTags(
  observations: readonly AgentOnlineEvalObservation[],
  tags: readonly string[] | undefined
): AgentOnlineEvalObservation[] {
  const scheduleTags = uniqueStrings(tags ?? []);
  if (scheduleTags.length === 0) {
    return [...observations];
  }
  return observations.map((observation) => ({
    ...observation,
    tags: uniqueStrings([...(observation.tags ?? []), ...scheduleTags])
  }));
}

function onlineEvalWorkerRunRecord(input: {
  readonly schedule: AgentReleaseOnlineEvalWorkerSchedule;
  readonly status: AgentReleaseOnlineEvalWorkerRunStatus;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly attempt: number;
  readonly due: AgentReleaseOnlineEvalWorkerDueState;
  readonly windows: readonly AgentReleaseOnlineEvalWindow[];
  readonly promotionDecisions: readonly AgentReleaseOnlineEvalPromotionDecision[];
  readonly summary: JsonObject;
  readonly error?: string;
}): AgentReleaseOnlineEvalWorkerRunRecord {
  const nextRunAt = addMs(input.startedAt, Math.max(1, Math.floor(input.schedule.intervalMs)));
  const fingerprint = stableFingerprint(cleanObject({
    scheduleId: input.schedule.id,
    startedAt: input.startedAt,
    status: input.status,
    attempt: input.attempt,
    windowIds: input.windows.map((window) => window.id),
    promotionDecisionIds: input.promotionDecisions.map((decision) => decision.id),
    summary: input.summary,
    error: input.error
  }));
  return cleanObject({
    id: `online_eval_worker_run_${fingerprint.slice(0, 16)}`,
    scheduleId: input.schedule.id,
    status: input.status,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    durationMs: input.durationMs,
    attempt: input.attempt,
    nextRunAt,
    due: toJsonValue(input.due),
    windows: toJsonValue(input.windows),
    promotionDecisions: toJsonValue(input.promotionDecisions),
    fingerprint,
    summary: input.summary,
    error: input.error
  }) as unknown as AgentReleaseOnlineEvalWorkerRunRecord;
}

function onlineEvalWorkerRunSummary(
  windows: readonly AgentReleaseOnlineEvalWindow[],
  decisions: readonly AgentReleaseOnlineEvalPromotionDecision[],
  status: AgentReleaseOnlineEvalWorkerRunStatus
): JsonObject {
  return cleanObject({
    status,
    windows: windows.length,
    passedWindows: windows.filter((window) => window.status === "passed").length,
    warningWindows: windows.filter((window) => window.status === "warning").length,
    failedWindows: windows.filter((window) => window.status === "failed").length,
    observations: windows.reduce((sum, window) => sum + window.evaluatedObservations, 0),
    promotionDecisions: decisions.length,
    promoted: decisions.filter((decision) => decision.status === "promoted").length,
    readyPromotions: decisions.filter((decision) => decision.status === "ready").length,
    blockedPromotions: decisions.filter((decision) => decision.status === "blocked" || decision.status === "not_ready").length
  });
}

export function filterOnlineEvalWorkerRuns(
  runs: readonly AgentReleaseOnlineEvalWorkerRunRecord[],
  filter: AgentReleaseOnlineEvalWorkerRunFilter
): AgentReleaseOnlineEvalWorkerRunRecord[] {
  const filtered = runs
    .filter((run) => filter.scheduleId === undefined || run.scheduleId === filter.scheduleId)
    .filter((run) => filter.status === undefined || run.status === filter.status)
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  return filter.limit !== undefined ? filtered.slice(-Math.max(0, Math.floor(filter.limit))) : filtered;
}

function latestOnlineEvalWorkerRun(
  runs: readonly AgentReleaseOnlineEvalWorkerRunRecord[],
  scheduleId: string
): AgentReleaseOnlineEvalWorkerRunRecord | undefined {
  return filterOnlineEvalWorkerRuns(runs, { scheduleId }).at(-1);
}

function addMs(value: string, ms: number): string {
  return new Date(Date.parse(value) + ms).toISOString();
}

function numberFromJson(value: JsonObject, key: string): number {
  const item = value[key];
  return typeof item === "number" ? item : 0;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isOnlineEvalWorkerRunRecord(value: unknown): value is AgentReleaseOnlineEvalWorkerRunRecord {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.scheduleId === "string" &&
    typeof value.status === "string" &&
    typeof value.startedAt === "string" &&
    Array.isArray(value.windows) &&
    Array.isArray(value.promotionDecisions);
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ENOENT";
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function stableJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item as JsonValue)).join(",")}]`;
  }
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as JsonObject)[key] as JsonValue)}`).join(",")}}`;
}

function cleanObject<T extends Record<string, unknown>>(value: T): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      output[key] = toJsonValue(item);
    }
  }
  return output;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => toJsonValue(item));
  }
  if (typeof value === "object" && value !== null) {
    return cleanObject(value as Record<string, unknown>);
  }
  return String(value);
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { maskedEventErrorText } from "./known-value-error-text.js";
import { parseJsonOfFile } from "@omega/memory/json-fault";
