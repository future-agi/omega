import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso, type JsonObject } from "@omega/core";
import { createTerminalBenchScheduledRunPlan } from "./schedules.js";
import type {
  TerminalBenchScheduledRunCycleOptions,
  TerminalBenchScheduledRunRecord,
  TerminalBenchScheduledRunRecordFilter,
  TerminalBenchScheduledRunRecordInput,
  TerminalBenchScheduledRunRecordStatus,
  TerminalBenchScheduledRunRecordStore
} from "./types.js";

interface ScheduledRunStorePayload {
  readonly version: 1;
  readonly records: readonly TerminalBenchScheduledRunRecord[];
}

export class InMemoryTerminalBenchScheduledRunRecordStore implements TerminalBenchScheduledRunRecordStore {
  private readonly records = new Map<string, TerminalBenchScheduledRunRecord>();

  async save(input: TerminalBenchScheduledRunRecordInput): Promise<TerminalBenchScheduledRunRecord> {
    const existing = this.records.get(terminalBenchScheduledRunRecordId(input));
    const record = createTerminalBenchScheduledRunRecord(input, existing);
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<TerminalBenchScheduledRunRecord | undefined> {
    return this.records.get(id);
  }

  async list(filter: TerminalBenchScheduledRunRecordFilter = {}): Promise<TerminalBenchScheduledRunRecord[]> {
    return filterScheduledRunRecords(Array.from(this.records.values()), filter);
  }

  async latest(filter: TerminalBenchScheduledRunRecordFilter = {}): Promise<TerminalBenchScheduledRunRecord | undefined> {
    return (await this.list(filter)).at(-1);
  }
}

export class FileTerminalBenchScheduledRunRecordStore implements TerminalBenchScheduledRunRecordStore {
  private loaded = false;
  private records = new Map<string, TerminalBenchScheduledRunRecord>();

  constructor(private readonly filePath: string) {}

  async save(input: TerminalBenchScheduledRunRecordInput): Promise<TerminalBenchScheduledRunRecord> {
    await this.load();
    const existing = this.records.get(terminalBenchScheduledRunRecordId(input));
    const record = createTerminalBenchScheduledRunRecord(input, existing);
    this.records.set(record.id, record);
    await this.flush();
    return record;
  }

  async get(id: string): Promise<TerminalBenchScheduledRunRecord | undefined> {
    await this.load();
    return this.records.get(id);
  }

  async list(filter: TerminalBenchScheduledRunRecordFilter = {}): Promise<TerminalBenchScheduledRunRecord[]> {
    await this.load();
    return filterScheduledRunRecords(Array.from(this.records.values()), filter);
  }

  async latest(filter: TerminalBenchScheduledRunRecordFilter = {}): Promise<TerminalBenchScheduledRunRecord | undefined> {
    return (await this.list(filter)).at(-1);
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const payload = isJsonObject(raw) ? raw as { readonly records?: unknown } : {};
      const records = Array.isArray(payload.records) ? payload.records : [];
      this.records = new Map(records.filter(isScheduledRunRecord).map((record) => [record.id, record]));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    this.loaded = true;
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    const payload: ScheduledRunStorePayload = {
      version: 1,
      records: sortScheduledRunRecords(Array.from(this.records.values())).map(terminalBenchScheduledRunRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export async function runTerminalBenchScheduledRunCycle(
  options: TerminalBenchScheduledRunCycleOptions
): Promise<TerminalBenchScheduledRunRecord> {
  const plan = options.plan ?? createTerminalBenchScheduledRunPlan(options);
  if (!plan.due) {
    const skippedMetadata = cleanObject({
      ...(options.metadata ?? {}),
      source: "terminal-bench-schedule-cycle",
      executed: false
    });
    const skipped = createTerminalBenchScheduledRunRecord({
      plan,
      status: "skipped",
      metadata: skippedMetadata
    });
    if (options.recordSkippedRuns === true) {
      await options.runStore?.save({ plan, status: "skipped", metadata: skippedMetadata });
    }
    return skipped;
  }

  const plannedMetadata = cleanObject({
    ...(options.metadata ?? {}),
    source: "terminal-bench-schedule-cycle",
    executed: false
  });
  const planned = createTerminalBenchScheduledRunRecord({
    plan,
    status: "planned",
    metadata: plannedMetadata
  });
  if (options.execute !== true) {
    if (options.recordPlannedRuns !== false) {
      await options.runStore?.save({ plan, status: "planned", metadata: plannedMetadata });
    }
    return planned;
  }
  if (options.executor === undefined) {
    const endedAt = nowIso();
    const failedMetadata = cleanObject({
      ...(options.metadata ?? {}),
      source: "terminal-bench-schedule-cycle",
      executed: true
    });
    const failed = createTerminalBenchScheduledRunRecord({
      plan,
      status: "failed",
      startedAt: plan.generatedAt,
      endedAt,
      exitCode: 1,
      error: "Scheduled Terminal-Bench execution requires an executor.",
      metadata: failedMetadata
    });
    await options.runStore?.save({
      plan,
      status: "failed",
      startedAt: plan.generatedAt,
      endedAt,
      exitCode: 1,
      error: "Scheduled Terminal-Bench execution requires an executor.",
      metadata: failedMetadata
    });
    return failed;
  }

  const startedAt = nowIso();
  await options.runStore?.save({
    plan,
    status: "started",
    startedAt,
    metadata: cleanObject({
      ...(options.metadata ?? {}),
      source: "terminal-bench-schedule-cycle",
      executed: true
    })
  });

  try {
    const result = await options.executor(plan);
    const endedAt = result.endedAt ?? nowIso();
    const status: TerminalBenchScheduledRunRecordStatus = result.exitCode === 0 ? "completed" : "failed";
    const recordInput: TerminalBenchScheduledRunRecordInput = {
      plan,
      status,
      startedAt: result.startedAt ?? startedAt,
      endedAt,
      exitCode: result.exitCode,
      ...(result.receiptPath !== undefined ? { receiptPath: result.receiptPath } : {}),
      ...(result.evidencePath !== undefined ? { evidencePath: result.evidencePath } : {}),
      ...(result.officialFailureFeedbackPath !== undefined ? { officialFailureFeedbackPath: result.officialFailureFeedbackPath } : {}),
      ...(result.attemptFeedbackPath !== undefined ? { attemptFeedbackPath: result.attemptFeedbackPath } : {}),
      ...(result.scoreLoopPath !== undefined ? { scoreLoopPath: result.scoreLoopPath } : {}),
      ...(result.top5PriorityPlanPath !== undefined ? { top5PriorityPlanPath: result.top5PriorityPlanPath } : {}),
      ...(result.evalResultPath !== undefined ? { evalResultPath: result.evalResultPath } : {}),
      ...(result.dashboardPath !== undefined ? { dashboardPath: result.dashboardPath } : {}),
      ...(result.controllerSummary !== undefined ? { controllerSummary: result.controllerSummary } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      metadata: cleanObject({
        ...(options.metadata ?? {}),
        ...(result.metadata ?? {}),
        source: "terminal-bench-schedule-cycle",
        executed: true
      })
    };
    const record = createTerminalBenchScheduledRunRecord(recordInput);
    await options.runStore?.save(recordInput);
    return record;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const recordInput = {
      plan,
      status: "failed" as const,
      startedAt,
      endedAt: nowIso(),
      exitCode: 1,
      error: message,
      metadata: cleanObject({
        ...(options.metadata ?? {}),
        source: "terminal-bench-schedule-cycle",
        executed: true
      })
    };
    const record = createTerminalBenchScheduledRunRecord(recordInput);
    await options.runStore?.save(recordInput);
    return record;
  }
}

export function createTerminalBenchScheduledRunRecord(
  input: TerminalBenchScheduledRunRecordInput,
  existing?: TerminalBenchScheduledRunRecord
): TerminalBenchScheduledRunRecord {
  const now = nowIso();
  const status = input.status ?? (input.plan.due ? "planned" : "skipped");
  return cleanObject({
    id: terminalBenchScheduledRunRecordId(input),
    scheduleId: input.plan.scheduleId,
    presetId: input.plan.presetId,
    runId: input.plan.runId,
    status,
    due: input.plan.due,
    dueReason: input.plan.dueState.reason,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    generatedAt: input.plan.generatedAt,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    exitCode: input.exitCode,
    receiptPath: input.receiptPath ?? input.plan.paths.receiptPath,
    evidencePath: input.evidencePath ?? input.plan.paths.evidencePath,
    officialFailureFeedbackPath: input.officialFailureFeedbackPath,
    attemptFeedbackPath: input.attemptFeedbackPath,
    scoreLoopPath: input.scoreLoopPath,
    top5PriorityPlanPath: input.top5PriorityPlanPath,
    evalResultPath: input.evalResultPath ?? input.plan.paths.evalResultPath,
    dashboardPath: input.dashboardPath ?? input.plan.paths.dashboardPath,
    controllerSummary: input.controllerSummary,
    error: input.error,
    plan: cloneJson(input.plan),
    metadata: mergeMetadata(input.plan.metadata, input.metadata)
  }) as unknown as TerminalBenchScheduledRunRecord;
}

export function terminalBenchScheduledRunRecordToJson(
  record: TerminalBenchScheduledRunRecord
): TerminalBenchScheduledRunRecord {
  return cleanObject({
    id: record.id,
    scheduleId: record.scheduleId,
    presetId: record.presetId,
    runId: record.runId,
    status: record.status,
    due: record.due,
    dueReason: record.dueReason,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    generatedAt: record.generatedAt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    exitCode: record.exitCode,
    receiptPath: record.receiptPath,
    evidencePath: record.evidencePath,
    officialFailureFeedbackPath: record.officialFailureFeedbackPath,
    attemptFeedbackPath: record.attemptFeedbackPath,
    scoreLoopPath: record.scoreLoopPath,
    top5PriorityPlanPath: record.top5PriorityPlanPath,
    evalResultPath: record.evalResultPath,
    dashboardPath: record.dashboardPath,
    controllerSummary: record.controllerSummary,
    error: record.error,
    plan: cloneJson(record.plan),
    metadata: record.metadata
  }) as unknown as TerminalBenchScheduledRunRecord;
}

export function summarizeTerminalBenchScheduledRunRecord(record: TerminalBenchScheduledRunRecord): JsonObject {
  return cleanObject({
    id: record.id,
    scheduleId: record.scheduleId,
    presetId: record.presetId,
    runId: record.runId,
    status: record.status,
    due: record.due,
    dueReason: record.dueReason,
    generatedAt: record.generatedAt,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    exitCode: record.exitCode,
    receiptPath: record.receiptPath,
    evidencePath: record.evidencePath,
    officialFailureFeedbackPath: record.officialFailureFeedbackPath,
    attemptFeedbackPath: record.attemptFeedbackPath,
    scoreLoopPath: record.scoreLoopPath,
    top5PriorityPlanPath: record.top5PriorityPlanPath,
    evalResultPath: record.evalResultPath,
    dashboardPath: record.dashboardPath,
    controllerSummary: record.controllerSummary,
    error: record.error,
    updatedAt: record.updatedAt
  });
}

export function summarizeTerminalBenchScheduledRunNextAction(record: TerminalBenchScheduledRunRecord): JsonObject {
  const decisionCommand = jsonStringField(record.controllerSummary, "decisionCommand");
  const top5NextCommand = jsonStringField(record.controllerSummary, "top5NextCommand");
  return cleanObject({
    id: record.id,
    scheduleId: record.scheduleId,
    presetId: record.presetId,
    runId: record.runId,
    status: record.status,
    due: record.due,
    dueReason: record.dueReason,
    scoreLoopPath: record.scoreLoopPath,
    top5PriorityPlanPath: record.top5PriorityPlanPath,
    controllerAction: jsonStringField(record.controllerSummary, "decisionAction"),
    selectedTop5Module: jsonStringField(record.controllerSummary, "selectedTop5Module"),
    decisionCommand,
    top5NextCommand,
    nextCommand: decisionCommand ?? top5NextCommand
  });
}

export function terminalBenchScheduledRunRecordId(
  input: Pick<TerminalBenchScheduledRunRecordInput, "plan">
): string {
  return `${input.plan.scheduleId}-${input.plan.runId}`;
}

export function filterScheduledRunRecords(
  records: readonly TerminalBenchScheduledRunRecord[],
  filter: TerminalBenchScheduledRunRecordFilter
): TerminalBenchScheduledRunRecord[] {
  const filtered = sortScheduledRunRecords(records).filter((record) => {
    if (filter.scheduleId !== undefined && record.scheduleId !== filter.scheduleId) {
      return false;
    }
    if (filter.presetId !== undefined && record.presetId !== filter.presetId) {
      return false;
    }
    if (filter.runId !== undefined && record.runId !== filter.runId) {
      return false;
    }
    if (filter.status !== undefined && record.status !== filter.status) {
      return false;
    }
    if (filter.due !== undefined && record.due !== filter.due) {
      return false;
    }
    return true;
  });
  return filter.limit !== undefined ? filtered.slice(-filter.limit) : filtered;
}

function sortScheduledRunRecords<T extends TerminalBenchScheduledRunRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) =>
    left.generatedAt.localeCompare(right.generatedAt) ||
    left.scheduleId.localeCompare(right.scheduleId) ||
    left.runId.localeCompare(right.runId)
  );
}

export function isScheduledRunRecord(value: unknown): value is TerminalBenchScheduledRunRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.scheduleId === "string" &&
    typeof value.presetId === "string" &&
    typeof value.runId === "string" &&
    isScheduledRunRecordStatus(value.status) &&
    typeof value.due === "boolean" &&
    typeof value.dueReason === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string" &&
    typeof value.generatedAt === "string" &&
    isJsonObject(value.plan)
  );
}

function isScheduledRunRecordStatus(value: unknown): value is TerminalBenchScheduledRunRecordStatus {
  return value === "skipped" || value === "planned" || value === "started" || value === "completed" || value === "failed";
}

function mergeMetadata(
  planMetadata: JsonObject | undefined,
  recordMetadata: JsonObject | undefined
): JsonObject | undefined {
  if (planMetadata === undefined && recordMetadata === undefined) {
    return undefined;
  }
  return {
    ...(planMetadata ?? {}),
    ...(recordMetadata ?? {})
  };
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function jsonStringField(object: JsonObject | undefined, key: string): string | undefined {
  const value = object?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
