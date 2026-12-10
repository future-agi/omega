import { randomUUID } from "node:crypto";
import { SerialQueue } from "./serial-queue.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso, type JsonObject } from "@omega/core";
import type {
  TerminalBenchRepairCheckpoint,
  TerminalBenchRepairCheckpointFilter,
  TerminalBenchRepairCheckpointInput,
  TerminalBenchRepairCheckpointStatus,
  TerminalBenchRepairCheckpointStore,
  TerminalBenchRepairStepResult
} from "./types.js";

interface RepairCheckpointStorePayload {
  readonly version: 1;
  readonly checkpoints: readonly TerminalBenchRepairCheckpoint[];
}

export class InMemoryTerminalBenchRepairCheckpointStore implements TerminalBenchRepairCheckpointStore {
  private readonly checkpoints = new Map<string, TerminalBenchRepairCheckpoint>();

  async save(input: TerminalBenchRepairCheckpointInput): Promise<TerminalBenchRepairCheckpoint> {
    const existing = this.checkpoints.get(terminalBenchRepairCheckpointId(input));
    const checkpoint = createTerminalBenchRepairCheckpoint(input, existing);
    this.checkpoints.set(checkpoint.id, checkpoint);
    return checkpoint;
  }

  async get(id: string): Promise<TerminalBenchRepairCheckpoint | undefined> {
    return this.checkpoints.get(id);
  }

  async list(filter: TerminalBenchRepairCheckpointFilter = {}): Promise<TerminalBenchRepairCheckpoint[]> {
    return filterRepairCheckpoints(Array.from(this.checkpoints.values()), filter);
  }

  async latest(filter: TerminalBenchRepairCheckpointFilter = {}): Promise<TerminalBenchRepairCheckpoint | undefined> {
    return (await this.list(filter)).at(-1);
  }
}

export class FileTerminalBenchRepairCheckpointStore implements TerminalBenchRepairCheckpointStore {
  private readonly writes = new SerialQueue();
  private loaded = false;
  private checkpoints = new Map<string, TerminalBenchRepairCheckpoint>();

  constructor(private readonly filePath: string) {}

  async save(input: TerminalBenchRepairCheckpointInput): Promise<TerminalBenchRepairCheckpoint> {
    await this.load();
    const existing = this.checkpoints.get(terminalBenchRepairCheckpointId(input));
    const checkpoint = createTerminalBenchRepairCheckpoint(input, existing);
    this.checkpoints.set(checkpoint.id, checkpoint);
    await this.flush();
    return checkpoint;
  }

  async get(id: string): Promise<TerminalBenchRepairCheckpoint | undefined> {
    await this.load();
    return this.checkpoints.get(id);
  }

  async list(filter: TerminalBenchRepairCheckpointFilter = {}): Promise<TerminalBenchRepairCheckpoint[]> {
    await this.load();
    return filterRepairCheckpoints(Array.from(this.checkpoints.values()), filter);
  }

  async latest(filter: TerminalBenchRepairCheckpointFilter = {}): Promise<TerminalBenchRepairCheckpoint | undefined> {
    return (await this.list(filter)).at(-1);
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const payload = isJsonObject(raw) ? raw as { readonly checkpoints?: unknown } : {};
      const checkpoints = Array.isArray(payload.checkpoints) ? payload.checkpoints : [];
      this.checkpoints = new Map(
        checkpoints.filter(isRepairCheckpoint).map((checkpoint) => [checkpoint.id, checkpoint])
      );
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
    const payload: RepairCheckpointStorePayload = {
      version: 1,
      checkpoints: sortRepairCheckpoints(Array.from(this.checkpoints.values())).map(repairCheckpointToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function createTerminalBenchRepairCheckpoint(
  input: TerminalBenchRepairCheckpointInput,
  existing?: TerminalBenchRepairCheckpoint
): TerminalBenchRepairCheckpoint {
  const now = nowIso();
  return cleanObject({
    id: terminalBenchRepairCheckpointId(input),
    runId: input.runId,
    taskId: input.taskId,
    status: input.status,
    sequence: input.sequence,
    iteration: input.iteration,
    branchId: input.branchId,
    parentRunId: input.parentRunId,
    resumeFromRunId: input.resumeFromRunId,
    inheritedSteps: input.inheritedSteps,
    iterationsCompleted: input.iterationsCompleted,
    stepId: input.stepId,
    phase: input.phase,
    steps: cloneJson(input.steps),
    completedSteps: input.steps.filter((step) => step.status !== "error").length,
    resumableSteps: terminalBenchRepairCheckpointResumeSteps(input).length,
    latestValidation: input.latestValidation,
    lastRunId: input.lastRunId,
    lastTraceId: input.lastTraceId,
    workspaceSnapshot: input.workspaceSnapshot,
    error: input.error,
    metadata: input.metadata,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  }) as unknown as TerminalBenchRepairCheckpoint;
}

export function terminalBenchRepairCheckpointResumeSteps(
  checkpoint: Pick<TerminalBenchRepairCheckpointInput, "steps">
): TerminalBenchRepairStepResult[] {
  return checkpoint.steps.filter((step) => step.status !== "error").map((step) => cloneJson(step));
}

export function repairCheckpointToJson(checkpoint: TerminalBenchRepairCheckpoint): TerminalBenchRepairCheckpoint {
  return cleanObject({
    id: checkpoint.id,
    runId: checkpoint.runId,
    taskId: checkpoint.taskId,
    status: checkpoint.status,
    sequence: checkpoint.sequence,
    iteration: checkpoint.iteration,
    branchId: checkpoint.branchId,
    parentRunId: checkpoint.parentRunId,
    resumeFromRunId: checkpoint.resumeFromRunId,
    inheritedSteps: checkpoint.inheritedSteps,
    iterationsCompleted: checkpoint.iterationsCompleted,
    stepId: checkpoint.stepId,
    phase: checkpoint.phase,
    steps: checkpoint.steps,
    completedSteps: checkpoint.completedSteps,
    resumableSteps: checkpoint.resumableSteps,
    latestValidation: checkpoint.latestValidation,
    lastRunId: checkpoint.lastRunId,
    lastTraceId: checkpoint.lastTraceId,
    workspaceSnapshot: checkpoint.workspaceSnapshot,
    error: checkpoint.error,
    metadata: checkpoint.metadata,
    createdAt: checkpoint.createdAt,
    updatedAt: checkpoint.updatedAt
  }) as unknown as TerminalBenchRepairCheckpoint;
}

export function summarizeTerminalBenchRepairCheckpoint(checkpoint: TerminalBenchRepairCheckpoint): JsonObject {
  return cleanObject({
    id: checkpoint.id,
    runId: checkpoint.runId,
    taskId: checkpoint.taskId,
    status: checkpoint.status,
    sequence: checkpoint.sequence,
    iteration: checkpoint.iteration,
    branchId: checkpoint.branchId,
    parentRunId: checkpoint.parentRunId,
    resumeFromRunId: checkpoint.resumeFromRunId,
    inheritedSteps: checkpoint.inheritedSteps,
    iterationsCompleted: checkpoint.iterationsCompleted,
    stepId: checkpoint.stepId,
    phase: checkpoint.phase,
    completedSteps: checkpoint.completedSteps,
    resumableSteps: checkpoint.resumableSteps,
    lastRunId: checkpoint.lastRunId,
    lastTraceId: checkpoint.lastTraceId,
    workspaceSnapshot: checkpoint.workspaceSnapshot,
    error: checkpoint.error,
    createdAt: checkpoint.createdAt,
    updatedAt: checkpoint.updatedAt
  });
}

export function terminalBenchRepairCheckpointId(input: Pick<TerminalBenchRepairCheckpointInput, "runId" | "sequence">): string {
  return `${input.runId}-checkpoint-${String(input.sequence).padStart(4, "0")}`;
}

function filterRepairCheckpoints(
  checkpoints: readonly TerminalBenchRepairCheckpoint[],
  filter: TerminalBenchRepairCheckpointFilter
): TerminalBenchRepairCheckpoint[] {
  const filtered = sortRepairCheckpoints(checkpoints).filter((checkpoint) => {
    if (filter.taskId !== undefined && checkpoint.taskId !== filter.taskId) {
      return false;
    }
    if (filter.runId !== undefined && checkpoint.runId !== filter.runId) {
      return false;
    }
    if (filter.branchId !== undefined && checkpoint.branchId !== filter.branchId) {
      return false;
    }
    if (filter.status !== undefined && checkpoint.status !== filter.status) {
      return false;
    }
    return true;
  });
  return filter.limit !== undefined ? filtered.slice(-filter.limit) : filtered;
}

function sortRepairCheckpoints<T extends TerminalBenchRepairCheckpoint>(checkpoints: readonly T[]): T[] {
  return [...checkpoints].sort(
    (left, right) =>
      left.createdAt.localeCompare(right.createdAt) ||
      left.runId.localeCompare(right.runId) ||
      left.sequence - right.sequence
  );
}

function isRepairCheckpoint(value: unknown): value is TerminalBenchRepairCheckpoint {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.runId === "string" &&
    typeof value.taskId === "string" &&
    isRepairCheckpointStatus(value.status) &&
    typeof value.sequence === "number" &&
    typeof value.iteration === "number" &&
    typeof value.inheritedSteps === "number" &&
    typeof value.iterationsCompleted === "number" &&
    Array.isArray(value.steps) &&
    typeof value.completedSteps === "number" &&
    typeof value.resumableSteps === "number" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function isRepairCheckpointStatus(value: unknown): value is TerminalBenchRepairCheckpointStatus {
  return (
    value === "started" ||
    value === "phase_started" ||
    value === "phase_completed" ||
    value === "validation_passed" ||
    value === "finalized" ||
    value === "error"
  );
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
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
