import { randomUUID } from "node:crypto";
import { SerialQueue } from "./serial-queue.js";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createId, nowIso, type JsonObject, type Sandbox } from "@omega/core";
import type {
  TerminalBenchTask,
  TerminalBenchWorkspaceSnapshot,
  TerminalBenchWorkspaceSnapshotFile,
  TerminalBenchWorkspaceSnapshotFilter,
  TerminalBenchWorkspaceSnapshotOptions,
  TerminalBenchWorkspaceSnapshotSkippedFile,
  TerminalBenchWorkspaceSnapshotStore
} from "./types.js";

interface WorkspaceSnapshotStorePayload {
  readonly version: 1;
  readonly snapshots: readonly TerminalBenchWorkspaceSnapshot[];
}

export class InMemoryTerminalBenchWorkspaceSnapshotStore implements TerminalBenchWorkspaceSnapshotStore {
  private readonly snapshots = new Map<string, TerminalBenchWorkspaceSnapshot>();

  async save(snapshot: TerminalBenchWorkspaceSnapshot): Promise<TerminalBenchWorkspaceSnapshot> {
    this.snapshots.set(snapshot.id, snapshot);
    return snapshot;
  }

  async get(id: string): Promise<TerminalBenchWorkspaceSnapshot | undefined> {
    return this.snapshots.get(id);
  }

  async list(filter: TerminalBenchWorkspaceSnapshotFilter = {}): Promise<TerminalBenchWorkspaceSnapshot[]> {
    return filterWorkspaceSnapshots(Array.from(this.snapshots.values()), filter);
  }

  async latest(filter: TerminalBenchWorkspaceSnapshotFilter = {}): Promise<TerminalBenchWorkspaceSnapshot | undefined> {
    return (await this.list(filter)).at(-1);
  }
}

export class FileTerminalBenchWorkspaceSnapshotStore implements TerminalBenchWorkspaceSnapshotStore {
  private readonly writes = new SerialQueue();
  private loaded = false;
  private snapshots = new Map<string, TerminalBenchWorkspaceSnapshot>();

  constructor(private readonly filePath: string) {}

  async save(snapshot: TerminalBenchWorkspaceSnapshot): Promise<TerminalBenchWorkspaceSnapshot> {
    await this.load();
    this.snapshots.set(snapshot.id, snapshot);
    await this.flush();
    return snapshot;
  }

  async get(id: string): Promise<TerminalBenchWorkspaceSnapshot | undefined> {
    await this.load();
    return this.snapshots.get(id);
  }

  async list(filter: TerminalBenchWorkspaceSnapshotFilter = {}): Promise<TerminalBenchWorkspaceSnapshot[]> {
    await this.load();
    return filterWorkspaceSnapshots(Array.from(this.snapshots.values()), filter);
  }

  async latest(filter: TerminalBenchWorkspaceSnapshotFilter = {}): Promise<TerminalBenchWorkspaceSnapshot | undefined> {
    return (await this.list(filter)).at(-1);
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const payload = isJsonObject(raw) ? raw as { readonly snapshots?: unknown } : {};
      const snapshots = Array.isArray(payload.snapshots) ? payload.snapshots : [];
      this.snapshots = new Map(snapshots.filter(isWorkspaceSnapshot).map((snapshot) => [snapshot.id, snapshot]));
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
    const payload: WorkspaceSnapshotStorePayload = {
      version: 1,
      snapshots: sortWorkspaceSnapshots(Array.from(this.snapshots.values())).map(workspaceSnapshotToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export async function createTerminalBenchWorkspaceSnapshot(
  task: TerminalBenchTask,
  sandbox: Sandbox,
  options: TerminalBenchWorkspaceSnapshotOptions = {}
): Promise<TerminalBenchWorkspaceSnapshot> {
  const forbiddenPaths = uniquePaths([
    "solution.sh",
    ...(task.paths.solution !== undefined ? [path.relative(task.taskDir, task.paths.solution)] : []),
    ...(options.excludePaths ?? [])
  ]).filter((value) => value && value !== ".");
  const maxFiles = options.maxFiles ?? 2_000;
  const maxFileBytes = options.maxFileBytes ?? 512_000;
  const files: TerminalBenchWorkspaceSnapshotFile[] = [];
  const skipped: TerminalBenchWorkspaceSnapshotSkippedFile[] = [];
  const candidates = await listSandboxFiles(sandbox);

  for (const filePath of candidates) {
    if (files.length >= maxFiles) {
      skipped.push({ path: filePath, reason: "max_files", message: `Workspace snapshot reached ${maxFiles} files.` });
      continue;
    }
    if (isForbiddenPath(filePath, forbiddenPaths)) {
      skipped.push({ path: filePath, reason: "forbidden" });
      continue;
    }

    try {
      const content = await sandbox.readFile(filePath);
      const bytes = Buffer.byteLength(content, "utf8");
      if (bytes > maxFileBytes) {
        skipped.push({ path: filePath, reason: "too_large", bytes });
        continue;
      }
      files.push({
        path: filePath,
        sha256: sha256(content),
        bytes
      });
    } catch (error) {
      skipped.push({
        path: filePath,
        reason: "read_error",
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const sortedFiles = [...files].sort((left, right) => left.path.localeCompare(right.path));
  const sortedSkipped = [...skipped].sort((left, right) => left.path.localeCompare(right.path) || left.reason.localeCompare(right.reason));
  const fingerprint = sha256(JSON.stringify({
    taskId: task.id,
    files: sortedFiles,
    skipped: sortedSkipped,
    forbiddenPaths,
    maxFiles,
    maxFileBytes
  }));

  return cleanObject({
    id: createId("tb_snapshot"),
    taskId: task.id,
    runId: options.runId,
    checkpointId: options.checkpointId,
    branchId: options.branchId,
    parentRunId: options.parentRunId,
    resumeFromRunId: options.resumeFromRunId,
    status: options.status,
    sequence: options.sequence,
    iteration: options.iteration,
    stepId: options.stepId,
    phase: options.phase,
    sandboxMode: sandbox.mode,
    createdAt: nowIso(),
    files: sortedFiles,
    skipped: sortedSkipped,
    fileCount: sortedFiles.length,
    skippedCount: sortedSkipped.length,
    totalBytes: sortedFiles.reduce((total, file) => total + file.bytes, 0),
    fingerprint,
    forbiddenPaths,
    maxFiles,
    maxFileBytes,
    benchmarkPrivate: true,
    metadata: options.metadata
  }) as unknown as TerminalBenchWorkspaceSnapshot;
}

export function terminalBenchWorkspaceSnapshotRef(snapshot: TerminalBenchWorkspaceSnapshot) {
  return {
    id: snapshot.id,
    fingerprint: snapshot.fingerprint,
    fileCount: snapshot.fileCount,
    skippedCount: snapshot.skippedCount,
    totalBytes: snapshot.totalBytes
  };
}

export function summarizeTerminalBenchWorkspaceSnapshot(snapshot: TerminalBenchWorkspaceSnapshot): JsonObject {
  return cleanObject({
    id: snapshot.id,
    taskId: snapshot.taskId,
    runId: snapshot.runId,
    checkpointId: snapshot.checkpointId,
    branchId: snapshot.branchId,
    parentRunId: snapshot.parentRunId,
    resumeFromRunId: snapshot.resumeFromRunId,
    status: snapshot.status,
    sequence: snapshot.sequence,
    iteration: snapshot.iteration,
    stepId: snapshot.stepId,
    phase: snapshot.phase,
    sandboxMode: snapshot.sandboxMode,
    createdAt: snapshot.createdAt,
    fileCount: snapshot.fileCount,
    skippedCount: snapshot.skippedCount,
    totalBytes: snapshot.totalBytes,
    fingerprint: snapshot.fingerprint,
    forbiddenPaths: [...snapshot.forbiddenPaths],
    maxFiles: snapshot.maxFiles,
    maxFileBytes: snapshot.maxFileBytes,
    benchmarkPrivate: snapshot.benchmarkPrivate
  });
}

export function workspaceSnapshotToJson(snapshot: TerminalBenchWorkspaceSnapshot): TerminalBenchWorkspaceSnapshot {
  return cleanObject({
    id: snapshot.id,
    taskId: snapshot.taskId,
    runId: snapshot.runId,
    checkpointId: snapshot.checkpointId,
    branchId: snapshot.branchId,
    parentRunId: snapshot.parentRunId,
    resumeFromRunId: snapshot.resumeFromRunId,
    status: snapshot.status,
    sequence: snapshot.sequence,
    iteration: snapshot.iteration,
    stepId: snapshot.stepId,
    phase: snapshot.phase,
    sandboxMode: snapshot.sandboxMode,
    createdAt: snapshot.createdAt,
    files: snapshot.files,
    skipped: snapshot.skipped,
    fileCount: snapshot.fileCount,
    skippedCount: snapshot.skippedCount,
    totalBytes: snapshot.totalBytes,
    fingerprint: snapshot.fingerprint,
    forbiddenPaths: snapshot.forbiddenPaths,
    maxFiles: snapshot.maxFiles,
    maxFileBytes: snapshot.maxFileBytes,
    benchmarkPrivate: snapshot.benchmarkPrivate,
    metadata: snapshot.metadata
  }) as unknown as TerminalBenchWorkspaceSnapshot;
}

function filterWorkspaceSnapshots(
  snapshots: readonly TerminalBenchWorkspaceSnapshot[],
  filter: TerminalBenchWorkspaceSnapshotFilter
): TerminalBenchWorkspaceSnapshot[] {
  const filtered = sortWorkspaceSnapshots(snapshots).filter((snapshot) => {
    if (filter.taskId !== undefined && snapshot.taskId !== filter.taskId) {
      return false;
    }
    if (filter.runId !== undefined && snapshot.runId !== filter.runId) {
      return false;
    }
    if (filter.checkpointId !== undefined && snapshot.checkpointId !== filter.checkpointId) {
      return false;
    }
    if (filter.branchId !== undefined && snapshot.branchId !== filter.branchId) {
      return false;
    }
    if (filter.status !== undefined && snapshot.status !== filter.status) {
      return false;
    }
    return true;
  });
  return filter.limit !== undefined ? filtered.slice(-filter.limit) : filtered;
}

function sortWorkspaceSnapshots<T extends TerminalBenchWorkspaceSnapshot>(snapshots: readonly T[]): T[] {
  return [...snapshots].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
}

async function listSandboxFiles(sandbox: Sandbox): Promise<string[]> {
  const result = await sandbox.run({
    command: "bash",
    args: ["-lc", "find . -type f ! -path './.git/*' ! -path './node_modules/*' ! -path './__pycache__/*' -print | sed 's#^./##' | sort"],
    cwd: ".",
    timeoutMs: 30_000
  });
  if (result.exitCode !== 0) {
    throw new Error(`Workspace snapshot file discovery failed: ${result.stderr || result.stdout}`);
  }
  return uniquePaths(result.stdout.split("\n").map((entry) => entry.trim()).filter(Boolean));
}

function isForbiddenPath(filePath: string, forbiddenPaths: readonly string[]): boolean {
  return forbiddenPaths.some((forbiddenPath) => filePath === forbiddenPath || filePath.startsWith(`${forbiddenPath}/`));
}

function uniquePaths(values: readonly string[]): string[] {
  return Array.from(new Set(values.map(normalizeSnapshotPath).filter(Boolean))).sort((left, right) => left.localeCompare(right));
}

function normalizeSnapshotPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isWorkspaceSnapshot(value: unknown): value is TerminalBenchWorkspaceSnapshot {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.taskId === "string" &&
    typeof value.sandboxMode === "string" &&
    typeof value.createdAt === "string" &&
    Array.isArray(value.files) &&
    Array.isArray(value.skipped) &&
    typeof value.fileCount === "number" &&
    typeof value.skippedCount === "number" &&
    typeof value.totalBytes === "number" &&
    typeof value.fingerprint === "string" &&
    Array.isArray(value.forbiddenPaths) &&
    typeof value.maxFiles === "number" &&
    typeof value.maxFileBytes === "number" &&
    value.benchmarkPrivate === true
  );
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
