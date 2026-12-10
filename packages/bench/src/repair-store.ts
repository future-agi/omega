import { randomUUID } from "node:crypto";
import { SerialQueue } from "./serial-queue.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso, type JsonObject } from "@omega/core";
import { analyzeTerminalBenchRepairFailure } from "./failure-taxonomy.js";
import type {
  TerminalBenchRepairRunResult,
  TerminalBenchRepairRunFilter,
  TerminalBenchRepairRunRecord,
  TerminalBenchRepairRunRecordInput,
  TerminalBenchRepairRunStore,
  TerminalBenchRepairRunStatus
} from "./types.js";

interface RepairStorePayload {
  readonly version: 1;
  readonly records: readonly TerminalBenchRepairRunRecord[];
}

export class InMemoryTerminalBenchRepairRunStore implements TerminalBenchRepairRunStore {
  private readonly records = new Map<string, TerminalBenchRepairRunRecord>();

  async save(input: TerminalBenchRepairRunRecordInput): Promise<TerminalBenchRepairRunRecord> {
    const existing = this.records.get(input.result.id);
    const record = createRepairRunRecord(input, existing);
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<TerminalBenchRepairRunRecord | undefined> {
    return this.records.get(id);
  }

  async list(filter: TerminalBenchRepairRunFilter = {}): Promise<TerminalBenchRepairRunRecord[]> {
    return filterRepairRunRecords(Array.from(this.records.values()), filter);
  }

  async latest(filter: TerminalBenchRepairRunFilter = {}): Promise<TerminalBenchRepairRunRecord | undefined> {
    return (await this.list(filter)).at(-1);
  }
}

export class FileTerminalBenchRepairRunStore implements TerminalBenchRepairRunStore {
  private readonly writes = new SerialQueue();
  private loaded = false;
  private records = new Map<string, TerminalBenchRepairRunRecord>();

  constructor(private readonly filePath: string) {}

  async save(input: TerminalBenchRepairRunRecordInput): Promise<TerminalBenchRepairRunRecord> {
    await this.load();
    const existing = this.records.get(input.result.id);
    const record = createRepairRunRecord(input, existing);
    this.records.set(record.id, record);
    await this.flush();
    return record;
  }

  async get(id: string): Promise<TerminalBenchRepairRunRecord | undefined> {
    await this.load();
    return this.records.get(id);
  }

  async list(filter: TerminalBenchRepairRunFilter = {}): Promise<TerminalBenchRepairRunRecord[]> {
    await this.load();
    return filterRepairRunRecords(Array.from(this.records.values()), filter);
  }

  async latest(filter: TerminalBenchRepairRunFilter = {}): Promise<TerminalBenchRepairRunRecord | undefined> {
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
      this.records = new Map(records.filter(isRepairRunRecord).map((record) => [record.id, record]));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    this.loaded = true;
  }

  /** Flushes run one at a time: concurrent saves used to share one temp path and fail on rename. */
  private flush(): Promise<void> {
    return this.writes.run(() => this.writeFileAtomically());
  }

  private async writeFileAtomically(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: RepairStorePayload = {
      version: 1,
      records: sortRepairRunRecords(Array.from(this.records.values())).map(repairRunRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function repairRunRecordToJson(record: TerminalBenchRepairRunRecord): TerminalBenchRepairRunRecord {
  return cleanObject({
    id: record.id,
    taskId: record.taskId,
    status: record.status,
    branchId: record.branchId,
    parentRunId: record.parentRunId,
    resumeFromRunId: record.resumeFromRunId,
    providerId: record.providerId,
    sandboxMode: record.sandboxMode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    traceIds: [...record.traceIds],
    runIds: [...record.runIds],
    iterationsCompleted: record.iterationsCompleted,
    inheritedSteps: record.inheritedSteps,
    steps: record.steps,
    finalValidationPassed: record.finalValidationPassed,
    failureAnalysis: record.failureAnalysis,
    result: cloneJson(record.result),
    metadata: record.metadata
  }) as unknown as TerminalBenchRepairRunRecord;
}

export function summarizeRepairRunRecord(record: TerminalBenchRepairRunRecord): JsonObject {
  return cleanObject({
    id: record.id,
    taskId: record.taskId,
    status: record.status,
    branchId: record.branchId,
    parentRunId: record.parentRunId,
    resumeFromRunId: record.resumeFromRunId,
    providerId: record.providerId,
    sandboxMode: record.sandboxMode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    traceIds: [...record.traceIds],
    runIds: [...record.runIds],
    iterationsCompleted: record.iterationsCompleted,
    inheritedSteps: record.inheritedSteps,
    steps: record.steps,
    finalValidationPassed: record.finalValidationPassed,
    failureAnalysis: record.failureAnalysis
  });
}

export function createRepairRunRecord(
  input: TerminalBenchRepairRunRecordInput,
  existing?: TerminalBenchRepairRunRecord
): TerminalBenchRepairRunRecord {
  const now = nowIso();
  const result = resultWithFailureAnalysis(input.result);
  const traceIds = uniqueStrings([
    ...result.steps.map((step) => step.traceId ?? ""),
    result.finalRun?.traceId ?? ""
  ]);
  const runIds = uniqueStrings([
    ...result.steps.map((step) => step.runId ?? ""),
    result.finalRun?.id ?? ""
  ]);
  return cleanObject({
    id: result.id,
    taskId: result.taskId,
    status: result.status,
    branchId: result.branchId,
    parentRunId: result.parentRunId,
    resumeFromRunId: result.resumeFromRunId,
    providerId: input.providerId,
    sandboxMode: input.sandboxMode,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    traceIds,
    runIds,
    iterationsCompleted: result.iterationsCompleted,
    inheritedSteps: result.inheritedSteps,
    steps: result.steps.length,
    finalValidationPassed: result.finalValidation?.passed,
    failureAnalysis: result.failureAnalysis,
    result: cloneJson(result),
    metadata: input.metadata
  }) as unknown as TerminalBenchRepairRunRecord;
}

export function filterRepairRunRecords(
  records: readonly TerminalBenchRepairRunRecord[],
  filter: TerminalBenchRepairRunFilter
): TerminalBenchRepairRunRecord[] {
  const filtered = sortRepairRunRecords(records).filter((record) => {
    if (filter.taskId !== undefined && record.taskId !== filter.taskId) {
      return false;
    }
    if (filter.branchId !== undefined && record.branchId !== filter.branchId) {
      return false;
    }
    if (filter.status !== undefined && record.status !== filter.status) {
      return false;
    }
    if (filter.failureCategory !== undefined && record.failureAnalysis?.primaryCategory !== filter.failureCategory) {
      return false;
    }
    return true;
  });
  return filter.limit !== undefined ? filtered.slice(-filter.limit) : filtered;
}

function resultWithFailureAnalysis(result: TerminalBenchRepairRunResult): TerminalBenchRepairRunResult {
  if (result.status === "passed" || result.failureAnalysis !== undefined) {
    return result;
  }
  const failureAnalysis = analyzeTerminalBenchRepairFailure(result);
  return failureAnalysis !== undefined ? { ...result, failureAnalysis } : result;
}

function sortRepairRunRecords<T extends TerminalBenchRepairRunRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function isRepairRunRecord(value: unknown): value is TerminalBenchRepairRunRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.taskId === "string" &&
    isRepairStatus(value.status) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string" &&
    Array.isArray(value.traceIds) &&
    Array.isArray(value.runIds) &&
    typeof value.iterationsCompleted === "number" &&
    typeof value.inheritedSteps === "number" &&
    typeof value.steps === "number" &&
    isJsonObject(value.result)
  );
}

function isRepairStatus(value: unknown): value is TerminalBenchRepairRunStatus {
  return value === "passed" || value === "failed" || value === "error";
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
