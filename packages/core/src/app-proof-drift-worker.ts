import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso } from "./id.js";
import { withFileStoreLock } from "./file-store-lock.js";
import {
  createAppProofBundleDriftAlertDeliveryPlan,
  createAppProofBundleDriftHistory,
  type AppProofBundleComparisonSeverity,
  type AppProofBundleDriftAlertDeliveryPlan,
  type AppProofBundleDriftAlertDeliveryPlanOptions,
  type AppProofBundleDriftAlertSink,
  type AppProofBundleDriftHistory,
  type AppProofBundleRecord,
  type AppProofBundleRecordFilter
} from "./eval-registry.js";
import {
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  type AppProofBundleDriftAlertDispatchResult,
  type AppProofBundleDriftAlertDispatchStore,
  type AppProofBundleDriftAlertDispatcherOptions
} from "./release-alerts.js";
import type { AppProofBundleDriftAlertDeliveryCadence } from "./eval-registry.js";
import type { JsonObject, JsonValue } from "./types.js";
import { ownField } from "./own-fields.js";
export type AppProofBundleDriftWorkerRunStatus =
  | "completed"
  | "attention_required"
  | "dispatch_failed"
  | "failed"
  | "skipped";

export interface AppProofBundleDriftWorkerSchedule {
  readonly id: string;
  readonly intervalMs: number;
  readonly bundleId?: string | undefined;
  readonly proofId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly workflowId?: string | undefined;
  readonly releaseId?: string | undefined;
  readonly tag?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly passed?: boolean | undefined;
  readonly historyLimit?: number | undefined;
  readonly minScoreRegression?: number | undefined;
  readonly maxCriticalRegressions?: number | undefined;
  readonly cadence?: AppProofBundleDriftAlertDeliveryCadence | undefined;
  readonly minSeverity?: AppProofBundleComparisonSeverity | undefined;
  readonly sinks?: readonly AppProofBundleDriftAlertSink[] | undefined;
  readonly maxDeliveries?: number | undefined;
  readonly dispatchAlerts?: boolean | undefined;
  readonly executeDispatch?: boolean | undefined;
  readonly retryLimit?: number | undefined;
  readonly retryBackoffMs?: number | undefined;
  readonly metadata?: JsonObject | undefined;
}

export interface AppProofBundleDriftWorkerDueState {
  readonly scheduleId: string;
  readonly due: boolean;
  readonly reason: "first_run" | "scheduled" | "retry" | "not_due";
  readonly now: string;
  readonly lastRunId?: string | undefined;
  readonly lastRunAt?: string | undefined;
  readonly nextRunAt?: string | undefined;
  readonly nextRetryAt?: string | undefined;
  readonly nextAttempt: number;
  readonly summary: string;
}

export interface AppProofBundleDriftWorkerRunRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly status: AppProofBundleDriftWorkerRunStatus;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly attempt: number;
  readonly nextRunAt: string;
  readonly nextRetryAt?: string | undefined;
  readonly due: AppProofBundleDriftWorkerDueState;
  readonly history?: AppProofBundleDriftHistory | undefined;
  readonly deliveryPlan?: AppProofBundleDriftAlertDeliveryPlan | undefined;
  readonly dispatchResult?: AppProofBundleDriftAlertDispatchResult | undefined;
  readonly fingerprint: string;
  readonly summary: JsonObject;
  readonly error?: string | undefined;
}

export interface AppProofBundleDriftWorkerRunFilter {
  readonly scheduleId?: string | undefined;
  readonly status?: AppProofBundleDriftWorkerRunStatus | undefined;
  readonly limit?: number | undefined;
}

export interface AppProofBundleDriftWorkerRunStore {
  recordRun(record: AppProofBundleDriftWorkerRunRecord): Promise<AppProofBundleDriftWorkerRunRecord>;
  getRun(id: string): Promise<AppProofBundleDriftWorkerRunRecord | undefined>;
  listRuns(filter?: AppProofBundleDriftWorkerRunFilter): Promise<AppProofBundleDriftWorkerRunRecord[]>;
}

export interface AppProofBundleDriftWorkerCycleOptions {
  readonly schedule: AppProofBundleDriftWorkerSchedule;
  readonly records: readonly AppProofBundleRecord[];
  readonly now?: string | undefined;
  readonly force?: boolean | undefined;
  readonly previousRuns?: readonly AppProofBundleDriftWorkerRunRecord[] | undefined;
  readonly runStore?: AppProofBundleDriftWorkerRunStore | undefined;
  readonly dispatchStore?: AppProofBundleDriftAlertDispatchStore | undefined;
  readonly senders?: AppProofBundleDriftAlertDispatcherOptions["senders"] | undefined;
  readonly httpPost?: AppProofBundleDriftAlertDispatcherOptions["httpPost"] | undefined;
  readonly consoleWriter?: AppProofBundleDriftAlertDispatcherOptions["consoleWriter"] | undefined;
  readonly recordSkippedRuns?: boolean | undefined;
}

export class InMemoryAppProofBundleDriftWorkerRunStore implements AppProofBundleDriftWorkerRunStore {
  private readonly runs = new Map<string, AppProofBundleDriftWorkerRunRecord>();

  async recordRun(record: AppProofBundleDriftWorkerRunRecord): Promise<AppProofBundleDriftWorkerRunRecord> {
    this.runs.set(record.id, record);
    return record;
  }

  async getRun(id: string): Promise<AppProofBundleDriftWorkerRunRecord | undefined> {
    return this.runs.get(id);
  }

  async listRuns(filter: AppProofBundleDriftWorkerRunFilter = {}): Promise<AppProofBundleDriftWorkerRunRecord[]> {
    return filterAppProofDriftWorkerRuns(Array.from(this.runs.values()), filter);
  }
}

export class FileAppProofBundleDriftWorkerRunStore implements AppProofBundleDriftWorkerRunStore {
  constructor(private readonly filePath: string) {}

  async recordRun(record: AppProofBundleDriftWorkerRunRecord): Promise<AppProofBundleDriftWorkerRunRecord> {
    return withFileStoreLock(this.filePath, "app proof drift worker run store", async () => {
      const runs = await this.readRuns();
      runs.set(record.id, storedAppProofDriftWorkerRun(record));
      await this.save(runs);
      return record;
    });
  }

  async getRun(id: string): Promise<AppProofBundleDriftWorkerRunRecord | undefined> {
    const runs = await this.readRuns();
    return runs.get(id);
  }

  async listRuns(filter: AppProofBundleDriftWorkerRunFilter = {}): Promise<AppProofBundleDriftWorkerRunRecord[]> {
    const runs = await this.readRuns();
    return filterAppProofDriftWorkerRuns(Array.from(runs.values()), filter);
  }

  // Each read owns its map; unlocked readers cannot replace a locked writer's state.
  // Writers re-read under the file lock to merge records committed by other instances.
  private async readRuns(): Promise<Map<string, AppProofBundleDriftWorkerRunRecord>> {
    const records = new Map<string, AppProofBundleDriftWorkerRunRecord>();
    try {
      const parsed = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const runs = isJsonObject(parsed) && Array.isArray(parsed.runs)
        ? parsed.runs
        : Array.isArray(parsed) ? parsed : [];
      for (const run of runs) {
        if (isAppProofDriftWorkerRunRecord(run)) {
          records.set(run.id, storedAppProofDriftWorkerRun(run));
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return records;
  }

  private async save(records: ReadonlyMap<string, AppProofBundleDriftWorkerRunRecord>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const runs = Array.from(records.values()).sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    await writeFile(tmpPath, `${JSON.stringify({ version: 1, runs }, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function appProofBundleDriftWorkerDueState(
  schedule: AppProofBundleDriftWorkerSchedule,
  previousRuns: readonly AppProofBundleDriftWorkerRunRecord[] = [],
  now = nowIso()
): AppProofBundleDriftWorkerDueState {
  const lastRun = latestAppProofDriftWorkerRun(previousRuns, schedule.id);
  if (lastRun === undefined) {
    return {
      scheduleId: schedule.id,
      due: true,
      reason: "first_run",
      now,
      nextAttempt: 1,
      summary: `App proof drift worker ${schedule.id} is due because it has no recorded runs.`
    };
  }
  const retryLimit = Math.max(0, Math.floor(schedule.retryLimit ?? 0));
  const retryable = lastRun.status === "failed" || lastRun.status === "dispatch_failed";
  if (retryable && lastRun.attempt <= retryLimit && lastRun.nextRetryAt !== undefined && now >= lastRun.nextRetryAt) {
    return {
      scheduleId: schedule.id,
      due: true,
      reason: "retry",
      now,
      lastRunId: lastRun.id,
      lastRunAt: lastRun.startedAt,
      nextRunAt: lastRun.nextRunAt,
      nextRetryAt: lastRun.nextRetryAt,
      nextAttempt: lastRun.attempt + 1,
      summary: `App proof drift worker ${schedule.id} is due for retry attempt ${lastRun.attempt + 1}.`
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
      summary: `App proof drift worker ${schedule.id} is due on schedule.`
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
    nextRetryAt: retryable ? lastRun.nextRetryAt : undefined,
    nextAttempt: retryable && lastRun.attempt <= retryLimit ? lastRun.attempt + 1 : 1,
    summary: `App proof drift worker ${schedule.id} is not due until ${lastRun.nextRunAt}.`
  };
}

export async function runAppProofBundleDriftWorkerCycle(
  options: AppProofBundleDriftWorkerCycleOptions
): Promise<AppProofBundleDriftWorkerRunRecord> {
  const startedAt = options.now ?? nowIso();
  const startMs = Date.now();
  const previousRuns = options.previousRuns ?? await options.runStore?.listRuns({ scheduleId: options.schedule.id }) ?? [];
  const due = appProofBundleDriftWorkerDueState(options.schedule, previousRuns, startedAt);
  if (!due.due && options.force !== true) {
    const skipped = appProofDriftWorkerRunRecord({
      schedule: options.schedule,
      status: "skipped",
      startedAt,
      completedAt: startedAt,
      durationMs: 0,
      attempt: due.nextAttempt,
      due,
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
    const history = createAppProofBundleDriftHistory(options.records, historyOptionsFromSchedule(options.schedule, startedAt));
    const deliveryPlan = createAppProofBundleDriftAlertDeliveryPlan(history, deliveryOptionsFromSchedule(options.schedule, startedAt));
    const dispatchResult = options.schedule.dispatchAlerts === true
      ? await dispatchAppProofBundleDriftAlertDeliveryPlan(deliveryPlan, {
        dispatchedAt: startedAt,
        dryRun: options.schedule.executeDispatch !== true,
        maxDeliveries: options.schedule.maxDeliveries,
        store: options.dispatchStore,
        senders: options.senders,
        httpPost: options.httpPost,
        consoleWriter: options.consoleWriter
      })
      : undefined;
    const failedDispatches = dispatchResult?.records.filter((record) => record.status === "failed").length ?? 0;
    const status: AppProofBundleDriftWorkerRunStatus = failedDispatches > 0
      ? "dispatch_failed"
      : history.alerts.length > 0
        ? "attention_required"
        : "completed";
    const completedAt = startedAt;
    const record = appProofDriftWorkerRunRecord({
      schedule: options.schedule,
      status,
      startedAt,
      completedAt,
      durationMs: Date.now() - startMs,
      attempt: due.nextAttempt,
      due,
      history,
      deliveryPlan,
      ...(dispatchResult !== undefined ? { dispatchResult } : {}),
      summary: appProofDriftWorkerRunSummary(history, deliveryPlan, dispatchResult, status)
    });
    await options.runStore?.recordRun(record);
    return record;
  } catch (error) {
    const record = appProofDriftWorkerRunRecord({
      schedule: options.schedule,
      status: "failed",
      startedAt,
      completedAt: startedAt,
      durationMs: Date.now() - startMs,
      attempt: due.nextAttempt,
      due,
      summary: cleanObject({
        status: "failed",
        error: maskedEventErrorText(errorMessage(error)),
        nextRetryAt: nextRetryAt(options.schedule, due.nextAttempt, startedAt)
      }),
      error: maskedEventErrorText(errorMessage(error))
    });
    await options.runStore?.recordRun(record);
    return record;
  }
}

export function summarizeAppProofBundleDriftWorkerRun(record: AppProofBundleDriftWorkerRunRecord): JsonObject {
  return cleanObject({
    id: record.id,
    scheduleId: record.scheduleId,
    status: record.status,
    startedAt: record.startedAt,
    attempt: record.attempt,
    nextRunAt: record.nextRunAt,
    nextRetryAt: record.nextRetryAt,
    due: record.due,
    historyId: record.history?.id,
    deliveryPlanId: record.deliveryPlan?.id,
    dispatchId: record.dispatchResult?.id,
    summary: record.summary,
    error: record.error
  });
}

export function formatAppProofBundleDriftWorkerRun(record: AppProofBundleDriftWorkerRunRecord): string {
  return [
    `Omega app proof drift worker: ${record.status}`,
    `Schedule: ${record.scheduleId}`,
    `Attempt: ${record.attempt}`,
    `Next run: ${record.nextRunAt}`,
    record.nextRetryAt !== undefined ? `Next retry: ${record.nextRetryAt}` : undefined,
    `Records: ${numberFromJson(record.summary, "records")}`,
    `Compared: ${numberFromJson(record.summary, "compared")}`,
    `Alerts: ${numberFromJson(record.summary, "alerts")}`,
    `Deliveries: ${numberFromJson(record.summary, "deliveries")}`,
    `Dispatch failures: ${numberFromJson(record.summary, "failedDispatches")}`,
    record.error !== undefined ? `Error: ${record.error}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
}

function historyOptionsFromSchedule(
  schedule: AppProofBundleDriftWorkerSchedule,
  generatedAt: string
): AppProofBundleRecordFilter & {
  readonly generatedAt: string;
  readonly minScoreRegression?: number;
  readonly maxCriticalRegressions?: number;
} {
  return definedRawObject({
    bundleId: schedule.bundleId,
    proofId: schedule.proofId,
    agentId: schedule.agentId,
    workflowId: schedule.workflowId,
    releaseId: schedule.releaseId,
    tag: schedule.tag,
    tags: schedule.tags,
    passed: schedule.passed,
    limit: schedule.historyLimit,
    generatedAt,
    minScoreRegression: schedule.minScoreRegression,
    maxCriticalRegressions: schedule.maxCriticalRegressions
  }) as unknown as ReturnType<typeof historyOptionsFromSchedule>;
}

function deliveryOptionsFromSchedule(
  schedule: AppProofBundleDriftWorkerSchedule,
  generatedAt: string
): AppProofBundleDriftAlertDeliveryPlanOptions {
  return definedRawObject({
    generatedAt,
    cadence: schedule.cadence,
    minSeverity: schedule.minSeverity,
    sinks: schedule.sinks,
    maxDeliveries: schedule.maxDeliveries
  }) as unknown as AppProofBundleDriftAlertDeliveryPlanOptions;
}

function appProofDriftWorkerRunRecord(input: {
  readonly schedule: AppProofBundleDriftWorkerSchedule;
  readonly status: AppProofBundleDriftWorkerRunStatus;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly attempt: number;
  readonly due: AppProofBundleDriftWorkerDueState;
  readonly history?: AppProofBundleDriftHistory;
  readonly deliveryPlan?: AppProofBundleDriftAlertDeliveryPlan;
  readonly dispatchResult?: AppProofBundleDriftAlertDispatchResult;
  readonly summary: JsonObject;
  readonly error?: string;
}): AppProofBundleDriftWorkerRunRecord {
  const retryAt = input.status === "failed" || input.status === "dispatch_failed"
    ? nextRetryAt(input.schedule, input.attempt, input.startedAt)
    : undefined;
  const nextRunAt = addMs(input.startedAt, Math.max(1, Math.floor(input.schedule.intervalMs)));
  const fingerprint = stableFingerprint(cleanObject({
    scheduleId: input.schedule.id,
    startedAt: input.startedAt,
    status: input.status,
    attempt: input.attempt,
    historyId: input.history?.id,
    deliveryPlanId: input.deliveryPlan?.id,
    dispatchId: input.dispatchResult?.id,
    summary: input.summary,
    error: input.error
  }));
  return cleanObject({
    id: `appproof_drift_worker_run_${fingerprint.slice(0, 16)}`,
    scheduleId: input.schedule.id,
    status: input.status,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    durationMs: input.durationMs,
    attempt: input.attempt,
    nextRunAt,
    nextRetryAt: retryAt,
    due: toJsonValue(input.due),
    history: input.history !== undefined ? toJsonValue(input.history) : undefined,
    deliveryPlan: input.deliveryPlan !== undefined ? toJsonValue(storedAlertDeliveryPlan(input.deliveryPlan)) : undefined,
    dispatchResult: input.dispatchResult !== undefined ? toJsonValue(input.dispatchResult) : undefined,
    fingerprint,
    summary: input.summary,
    error: input.error
  }) as unknown as AppProofBundleDriftWorkerRunRecord;
}

function appProofDriftWorkerRunSummary(
  history: AppProofBundleDriftHistory,
  deliveryPlan: AppProofBundleDriftAlertDeliveryPlan,
  dispatchResult: AppProofBundleDriftAlertDispatchResult | undefined,
  status: AppProofBundleDriftWorkerRunStatus
): JsonObject {
  const failedDispatches = dispatchResult?.records.filter((record) => record.status === "failed").length ?? 0;
  return cleanObject({
    status,
    records: history.entries.length,
    compared: numberFromJson(history.summary, "compared"),
    alerts: history.alerts.length,
    criticalAlerts: history.alerts.filter((alert) => alert.severity === "critical").length,
    warningAlerts: history.alerts.filter((alert) => alert.severity === "warning").length,
    passRegressions: numberFromJson(history.summary, "passRegressions"),
    stoppedEarlyAlerts: numberFromJson(history.summary, "stoppedEarlyAlerts"),
    criticalRegressions: numberFromJson(history.summary, "criticalRegressions"),
    coverageRegressions: numberFromJson(history.summary, "coverageRegressions"),
    scoreRegressions: numberFromJson(history.summary, "scoreRegressions"),
    deliveries: deliveryPlan.deliveries.length,
    suppressions: deliveryPlan.suppressions.length,
    dispatchRecords: dispatchResult?.records.length ?? 0,
    failedDispatches,
    dryRunDispatches: dispatchResult?.records.filter((record) => record.status === "dry_run").length ?? 0,
    deliveredDispatches: dispatchResult?.records.filter((record) => record.status === "delivered").length ?? 0
  });
}

function nextRetryAt(schedule: AppProofBundleDriftWorkerSchedule, attempt: number, now: string): string | undefined {
  const retryLimit = Math.max(0, Math.floor(schedule.retryLimit ?? 0));
  if (attempt > retryLimit) {
    return undefined;
  }
  const backoffMs = Math.max(1, Math.floor(schedule.retryBackoffMs ?? 60_000));
  return addMs(now, backoffMs * Math.max(1, attempt));
}

export function filterAppProofDriftWorkerRuns(
  runs: readonly AppProofBundleDriftWorkerRunRecord[],
  filter: AppProofBundleDriftWorkerRunFilter
): AppProofBundleDriftWorkerRunRecord[] {
  const filtered = runs
    .filter((run) =>
      (filter.scheduleId === undefined || run.scheduleId === filter.scheduleId) &&
      (filter.status === undefined || run.status === filter.status)
    )
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  return filter.limit !== undefined && filter.limit > 0
    ? filtered.slice(-Math.floor(filter.limit))
    : filtered;
}

function latestAppProofDriftWorkerRun(
  runs: readonly AppProofBundleDriftWorkerRunRecord[],
  scheduleId: string
): AppProofBundleDriftWorkerRunRecord | undefined {
  return filterAppProofDriftWorkerRuns(runs, { scheduleId }).at(-1);
}

function addMs(iso: string, ms: number): string {
  const timestamp = Date.parse(iso);
  const base = Number.isFinite(timestamp) ? timestamp : Date.now();
  return new Date(base + ms).toISOString();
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

function definedRawObject(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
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

export function isAppProofDriftWorkerRunRecord(value: unknown): value is AppProofBundleDriftWorkerRunRecord {
  return isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.scheduleId === "string" &&
    typeof value.status === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.nextRunAt === "string" &&
    typeof value.fingerprint === "string";
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function numberFromJson(value: JsonObject, key: string): number {
  const item = value[key];
  return typeof item === "number" ? item : 0;
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { maskedEventErrorText } from "./known-value-error-text.js";
import { alertDestinationOrigin, storedAlertDeliveryPlan } from "./alert-http-post.js";

/**
 * A run record as a file store keeps and reads it: the delivery plan holds each sink id with the target's scheme
 * and host as `destination`, and a dispatch record target and request URL hold the scheme and host, so a record
 * an older version wrote with the full hook URL reads back and is re-written without it.
 */
function storedAppProofDriftWorkerRun(run: AppProofBundleDriftWorkerRunRecord): AppProofBundleDriftWorkerRunRecord {
  const deliveryPlan = run.deliveryPlan !== undefined && Array.isArray(run.deliveryPlan.sinks) && Array.isArray(run.deliveryPlan.deliveries)
    ? storedAlertDeliveryPlan(run.deliveryPlan)
    : run.deliveryPlan;
  const dispatchResult = run.dispatchResult !== undefined && Array.isArray(run.dispatchResult.records)
    ? {
      ...run.dispatchResult,
      records: run.dispatchResult.records.map((record) => {
        const local = record.sinkKind === "file" || record.transport === "file" || record.transport === "outbox";
        const target = record.target === undefined || local ? record.target : alertDestinationOrigin(record.target);
        const requestUrl = record.request !== undefined ? ownField(record.request, "url") : undefined;
        const request = typeof requestUrl === "string"
          ? { ...record.request, url: alertDestinationOrigin(requestUrl) }
          : record.request;
        return cleanObject({ ...record, target, request }) as unknown as typeof record;
      })
    }
    : run.dispatchResult;
  return cleanObject({ ...run, deliveryPlan, dispatchResult }) as unknown as AppProofBundleDriftWorkerRunRecord;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
