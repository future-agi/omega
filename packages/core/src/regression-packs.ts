import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { nowIso } from "./id.js";
import { assertEvalSuite, type EvalSuite } from "./evals.js";
import { assertWorkflowEvalSuite, type WorkflowEvalSuite } from "./workflow-evals.js";
import { evalSuiteFingerprint, workflowEvalSuiteFingerprint } from "./eval-registry.js";
import { withFileStoreLock } from "./file-store-lock.js";
import type { JsonObject, JsonValue } from "./types.js";

export type RegressionPackKind = "agent" | "workflow";
export type RegressionPackStatus = "candidate" | "reviewed" | "rejected" | "promoted";

export interface RegressionPackRecordCreateInput {
  readonly kind: RegressionPackKind;
  readonly suite: EvalSuite | WorkflowEvalSuite;
  readonly packId?: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly reviewNotes?: string;
  readonly status?: RegressionPackStatus;
  readonly sourceTraceIds?: readonly string[];
  readonly sourceRunIds?: readonly string[];
  readonly sourceEvalRunId?: string;
  readonly sourceWorkflowEvalRunId?: string;
  readonly baselinePackId?: string;
  readonly releaseId?: string;
  readonly environment?: string;
  readonly tags?: readonly string[];
  readonly previousVersionId?: string;
  readonly forceNewVersion?: boolean;
  readonly metadata?: JsonObject;
}

export interface RegressionPackReviewInput {
  readonly status: RegressionPackStatus;
  readonly reviewerId?: string;
  readonly reviewNotes?: string;
  readonly releaseId?: string;
  readonly baselinePackId?: string;
  readonly metadata?: JsonObject;
}

export interface RegressionPackRecord {
  readonly id: string;
  readonly packId: string;
  readonly version: number;
  readonly kind: RegressionPackKind;
  readonly status: RegressionPackStatus;
  readonly fingerprint: string;
  readonly suiteId: string;
  readonly suiteName?: string;
  readonly suiteDescription?: string;
  readonly suite: EvalSuite | WorkflowEvalSuite;
  readonly cases: number;
  readonly judges: number;
  readonly sourceTraceIds: readonly string[];
  readonly sourceRunIds: readonly string[];
  readonly sourceEvalRunId?: string;
  readonly sourceWorkflowEvalRunId?: string;
  readonly baselinePackId?: string;
  readonly releaseId?: string;
  readonly environment?: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly reviewedAt?: string;
  readonly reviewNotes?: string;
  readonly previousVersionId?: string;
  readonly metadata?: JsonObject;
}

export interface RegressionPackRecordFilter {
  readonly packId?: string;
  readonly kind?: RegressionPackKind;
  readonly status?: RegressionPackStatus;
  readonly sourceTraceId?: string;
  readonly sourceRunId?: string;
  readonly releaseId?: string;
  readonly baselinePackId?: string;
  readonly environment?: string;
  readonly ownerId?: string;
  readonly reviewerId?: string;
  readonly tag?: string;
  readonly tags?: readonly string[];
  readonly limit?: number;
}

export interface RegressionPackStore {
  save(input: RegressionPackRecordCreateInput): Promise<RegressionPackRecord>;
  get(id: string): Promise<RegressionPackRecord | undefined>;
  latest(packId: string): Promise<RegressionPackRecord | undefined>;
  list(filter?: RegressionPackRecordFilter | string): Promise<RegressionPackRecord[]>;
  review(id: string, input: RegressionPackReviewInput): Promise<RegressionPackRecord>;
}

interface RegressionPackStorePayload {
  readonly version: 1;
  readonly packs: readonly RegressionPackRecord[];
}

export class InMemoryRegressionPackStore implements RegressionPackStore {
  private readonly records = new Map<string, RegressionPackRecord>();

  async save(input: RegressionPackRecordCreateInput): Promise<RegressionPackRecord> {
    const record = createRegressionPackRecord(input, Array.from(this.records.values()));
    this.records.set(record.id, record);
    return record;
  }

  async get(id: string): Promise<RegressionPackRecord | undefined> {
    return this.records.get(id);
  }

  async latest(packId: string): Promise<RegressionPackRecord | undefined> {
    return latestRegressionPackRecord(Array.from(this.records.values()), normalizePackId(packId, packId));
  }

  async list(filter?: RegressionPackRecordFilter | string): Promise<RegressionPackRecord[]> {
    return filterRegressionPackRecords(Array.from(this.records.values()), filter);
  }

  async review(id: string, input: RegressionPackReviewInput): Promise<RegressionPackRecord> {
    const current = this.records.get(id);
    if (current === undefined) {
      throw new Error(`Regression pack not found: ${id}`);
    }
    const reviewed = reviewRegressionPackRecord(current, input);
    this.records.set(reviewed.id, reviewed);
    return reviewed;
  }
}

export class FileRegressionPackStore implements RegressionPackStore {
  constructor(private readonly filePath: string) {}

  async save(input: RegressionPackRecordCreateInput): Promise<RegressionPackRecord> {
    // Merge under the shared path lock: another process may have committed since our last read.
    return withFileStoreLock(this.filePath, "regression pack store", async () => {
      const records = await this.readRecords();
      const record = createRegressionPackRecord(input, Array.from(records.values()));
      records.set(record.id, record);
      await this.flush(records);
      return record;
    });
  }

  async get(id: string): Promise<RegressionPackRecord | undefined> {
    return (await this.readRecords()).get(id);
  }

  async latest(packId: string): Promise<RegressionPackRecord | undefined> {
    const records = await this.readRecords();
    return latestRegressionPackRecord(Array.from(records.values()), normalizePackId(packId, packId));
  }

  async list(filter?: RegressionPackRecordFilter | string): Promise<RegressionPackRecord[]> {
    const records = await this.readRecords();
    return filterRegressionPackRecords(Array.from(records.values()), filter);
  }

  async review(id: string, input: RegressionPackReviewInput): Promise<RegressionPackRecord> {
    return withFileStoreLock(this.filePath, "regression pack store", async () => {
      const records = await this.readRecords();
      const current = records.get(id);
      if (current === undefined) {
        throw new Error(`Regression pack not found: ${id}`);
      }
      const reviewed = reviewRegressionPackRecord(current, input);
      records.set(reviewed.id, reviewed);
      await this.flush(records);
      return reviewed;
    });
  }

  private async readRecords(): Promise<Map<string, RegressionPackRecord>> {
    // Each caller owns this snapshot; unlocked readers cannot replace a writer's records.
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const payload = isJsonObject(raw) ? raw as { readonly packs?: unknown } : {};
      const packs = Array.isArray(payload.packs) ? payload.packs : [];
      return new Map(packs.filter(isRegressionPackRecord).map((record) => [record.id, record]));
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      return new Map();
    }
  }

  private async flush(records: ReadonlyMap<string, RegressionPackRecord>): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: RegressionPackStorePayload = {
      version: 1,
      packs: sortedRegressionPackRecords(Array.from(records.values())).map(regressionPackRecordToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function regressionPackRecordToJson(record: RegressionPackRecord): RegressionPackRecord {
  return cleanObject({
    id: record.id,
    packId: record.packId,
    version: record.version,
    kind: record.kind,
    status: record.status,
    fingerprint: record.fingerprint,
    suiteId: record.suiteId,
    suiteName: record.suiteName,
    suiteDescription: record.suiteDescription,
    suite: cloneJson(record.suite),
    cases: record.cases,
    judges: record.judges,
    sourceTraceIds: [...record.sourceTraceIds],
    sourceRunIds: [...record.sourceRunIds],
    sourceEvalRunId: record.sourceEvalRunId,
    sourceWorkflowEvalRunId: record.sourceWorkflowEvalRunId,
    baselinePackId: record.baselinePackId,
    releaseId: record.releaseId,
    environment: record.environment,
    tags: [...record.tags],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ownerId: record.ownerId,
    reviewerId: record.reviewerId,
    reviewedAt: record.reviewedAt,
    reviewNotes: record.reviewNotes,
    previousVersionId: record.previousVersionId,
    metadata: record.metadata
  }) as unknown as RegressionPackRecord;
}

export function summarizeRegressionPackRecord(record: RegressionPackRecord): JsonObject {
  return cleanObject({
    id: record.id,
    packId: record.packId,
    version: record.version,
    kind: record.kind,
    status: record.status,
    fingerprint: record.fingerprint,
    suiteId: record.suiteId,
    name: record.suiteName ?? record.suiteId,
    description: record.suiteDescription,
    cases: record.cases,
    judges: record.judges,
    sourceTraceIds: [...record.sourceTraceIds],
    sourceRunIds: [...record.sourceRunIds],
    sourceEvalRunId: record.sourceEvalRunId,
    sourceWorkflowEvalRunId: record.sourceWorkflowEvalRunId,
    baselinePackId: record.baselinePackId,
    releaseId: record.releaseId,
    environment: record.environment,
    tags: [...record.tags],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ownerId: record.ownerId,
    reviewerId: record.reviewerId,
    reviewedAt: record.reviewedAt
  });
}

export function regressionPackFingerprint(kind: RegressionPackKind, suite: EvalSuite | WorkflowEvalSuite): string {
  return kind === "workflow" ? workflowEvalSuiteFingerprint(suite as WorkflowEvalSuite) : evalSuiteFingerprint(suite as EvalSuite);
}

function createRegressionPackRecord(
  input: RegressionPackRecordCreateInput,
  existing: readonly RegressionPackRecord[]
): RegressionPackRecord {
  validateRegressionSuite(input.kind, input.suite);
  const packId = normalizePackId(input.packId ?? input.suite.id, input.suite.id);
  const fingerprint = regressionPackFingerprint(input.kind, input.suite);
  const previous = latestRegressionPackRecord(existing, packId);
  if (!input.forceNewVersion && previous?.fingerprint === fingerprint && previous.status === (input.status ?? "candidate")) {
    return previous;
  }
  const version = previous === undefined ? 1 : previous.version + 1;
  const id = `regpack_${stableFingerprint(cleanObject({ packId, version, fingerprint })).slice(0, 16)}`;
  const createdAt = nowIso();
  const status = input.status ?? "candidate";
  const reviewedAt = status === "reviewed" || status === "rejected" || status === "promoted" ? createdAt : undefined;
  return cleanObject({
    id,
    packId,
    version,
    kind: input.kind,
    status,
    fingerprint,
    suiteId: input.suite.id,
    suiteName: input.suite.name,
    suiteDescription: input.suite.description,
    suite: cloneJson(input.suite),
    cases: input.suite.cases.length,
    judges: regressionSuiteJudgeCount(input.suite),
    sourceTraceIds: uniqueStrings(input.sourceTraceIds ?? sourceTraceIdsFromSuite(input.suite)),
    sourceRunIds: uniqueStrings(input.sourceRunIds ?? sourceRunIdsFromSuite(input.suite)),
    sourceEvalRunId: input.sourceEvalRunId,
    sourceWorkflowEvalRunId: input.sourceWorkflowEvalRunId,
    baselinePackId: input.baselinePackId,
    releaseId: input.releaseId,
    environment: input.environment,
    tags: uniqueStrings([...(input.tags ?? []), input.kind, "regression-pack"]),
    createdAt,
    updatedAt: createdAt,
    ownerId: input.ownerId,
    reviewerId: input.reviewerId,
    reviewedAt,
    reviewNotes: input.reviewNotes,
    previousVersionId: input.previousVersionId ?? previous?.id,
    metadata: input.metadata
  }) as unknown as RegressionPackRecord;
}

function reviewRegressionPackRecord(record: RegressionPackRecord, input: RegressionPackReviewInput): RegressionPackRecord {
  const updatedAt = nowIso();
  return cleanObject({
    ...record,
    status: input.status,
    updatedAt,
    reviewerId: input.reviewerId ?? record.reviewerId,
    reviewedAt: input.status === "candidate" ? undefined : updatedAt,
    reviewNotes: input.reviewNotes ?? record.reviewNotes,
    releaseId: input.releaseId ?? record.releaseId,
    baselinePackId: input.baselinePackId ?? record.baselinePackId,
    metadata: cleanObject({
      ...(record.metadata ?? {}),
      ...(input.metadata ?? {})
    })
  }) as unknown as RegressionPackRecord;
}

function latestRegressionPackRecord(records: readonly RegressionPackRecord[], packId: string): RegressionPackRecord | undefined {
  return sortedRegressionPackRecords(records.filter((record) => record.packId === packId)).at(-1);
}

function filterRegressionPackRecords(records: readonly RegressionPackRecord[], filter?: RegressionPackRecordFilter | string): RegressionPackRecord[] {
  const normalized = typeof filter === "string" ? { packId: filter } : (filter ?? {});
  const tags = uniqueStrings([...(normalized.tags ?? []), ...(normalized.tag ? [normalized.tag] : [])]);
  const filtered = sortedRegressionPackRecords(records).filter((record) => {
    if (normalized.packId !== undefined && record.packId !== normalizePackId(normalized.packId, normalized.packId)) return false;
    if (normalized.kind !== undefined && record.kind !== normalized.kind) return false;
    if (normalized.status !== undefined && record.status !== normalized.status) return false;
    if (normalized.sourceTraceId !== undefined && !record.sourceTraceIds.includes(normalized.sourceTraceId)) return false;
    if (normalized.sourceRunId !== undefined && !record.sourceRunIds.includes(normalized.sourceRunId)) return false;
    if (normalized.releaseId !== undefined && record.releaseId !== normalized.releaseId) return false;
    if (normalized.baselinePackId !== undefined && record.baselinePackId !== normalized.baselinePackId) return false;
    if (normalized.environment !== undefined && record.environment !== normalized.environment) return false;
    if (normalized.ownerId !== undefined && record.ownerId !== normalized.ownerId) return false;
    if (normalized.reviewerId !== undefined && record.reviewerId !== normalized.reviewerId) return false;
    return tags.every((tag) => record.tags.includes(tag));
  });
  return normalized.limit !== undefined ? filtered.slice(-normalized.limit) : filtered;
}

function sortedRegressionPackRecords<T extends RegressionPackRecord>(records: readonly T[]): T[] {
  return [...records].sort((left, right) => {
    if (left.packId !== right.packId) return left.packId.localeCompare(right.packId);
    if (left.version !== right.version) return left.version - right.version;
    return left.createdAt.localeCompare(right.createdAt);
  });
}

function validateRegressionSuite(kind: RegressionPackKind, suite: EvalSuite | WorkflowEvalSuite): void {
  if (kind === "workflow") {
    assertWorkflowEvalSuite(suite);
    return;
  }
  assertEvalSuite(suite);
}

function regressionSuiteJudgeCount(suite: EvalSuite | WorkflowEvalSuite): number {
  return (suite.judges ?? []).length + suite.cases.reduce((count, evalCase) => count + (evalCase.judges?.length ?? 0), 0);
}

function sourceTraceIdsFromSuite(suite: EvalSuite | WorkflowEvalSuite): string[] {
  return uniqueStrings([
    stringValue(suite.metadata?.sourceTraceId),
    ...stringListValue(suite.metadata?.sourceTraceIds),
    ...suite.cases.map((evalCase) => stringValue(evalCase.metadata?.sourceTraceId)),
    ...suite.cases.flatMap((evalCase) => stringListValue(evalCase.metadata?.sourceTraceIds))
  ].filter((value): value is string => value !== undefined));
}

function sourceRunIdsFromSuite(suite: EvalSuite | WorkflowEvalSuite): string[] {
  return uniqueStrings([
    stringValue(suite.metadata?.sourceRunId),
    ...stringListValue(suite.metadata?.sourceRunIds),
    ...suite.cases.map((evalCase) => stringValue(evalCase.metadata?.sourceRunId)),
    ...suite.cases.flatMap((evalCase) => stringListValue(evalCase.metadata?.sourceRunIds))
  ].filter((value): value is string => value !== undefined));
}

function isRegressionPackRecord(value: unknown): value is RegressionPackRecord {
  return (
    isJsonObject(value) &&
    typeof value.id === "string" &&
    typeof value.packId === "string" &&
    typeof value.version === "number" &&
    isRegressionPackKind(value.kind) &&
    isRegressionPackStatus(value.status) &&
    typeof value.fingerprint === "string" &&
    typeof value.suiteId === "string" &&
    isJsonObject(value.suite) &&
    typeof value.cases === "number" &&
    typeof value.judges === "number" &&
    Array.isArray(value.sourceTraceIds) &&
    Array.isArray(value.sourceRunIds) &&
    Array.isArray(value.tags) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function isRegressionPackKind(value: unknown): value is RegressionPackKind {
  return value === "agent" || value === "workflow";
}

function isRegressionPackStatus(value: unknown): value is RegressionPackStatus {
  return value === "candidate" || value === "reviewed" || value === "rejected" || value === "promoted";
}

function normalizePackId(value: string, fallback: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || fallback.trim() || "regression-pack";
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(object[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringListValue(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
