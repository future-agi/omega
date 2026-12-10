import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import { nowIso } from "./id.js";
import { omegaDurableTaskStepClaimOf } from "./durable-task-claim.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-durable-task-journal-record/v0` is the step-level ledger that sits under
 * durable runs. A durable-task executor can ask for an `idempotencyKey` before
 * running a non-deterministic activity; if a succeeded record already exists, it
 * replays the journaled result instead of re-firing the side effect.
 */
export const OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL = "omega-durable-task-journal-record/v0" as const;

/**
 * `compute`: pure, always re-run on replay. `activity`: a side effect, replayed from the journal once
 * it succeeded. `memory_write`: a governed memory write, replayed once it succeeded.
 */
export type OmegaDurableTaskStepKind = "compute" | "activity" | "memory_write";

/**
 * A step record's status. Legal transitions: `started` → `succeeded` or `failed`, and `succeeded` →
 * `compensated`. Any other change to a saved record is refused.
 */
export type OmegaDurableTaskJournalStatus =
  | "started"
  | "succeeded"
  | "failed"
  | "compensated";

/** What a compensator needs to undo a step: the snapshot taken before it and what it wrote. */
export interface OmegaDurableTaskJournalRollbackRefs {
  /** Id of the snapshot bundle to restore. */
  readonly rollbackBundleId?: string;
  /** Id of the snapshot inside that bundle; checked before restoring. */
  readonly rollbackSnapshotId?: string;
  /** Ids of the memory records the step wrote. */
  readonly memoryRecordIds?: readonly string[];
}

/** One step record to save in a journal. Saving the same idempotency key again updates that record. */
export interface OmegaDurableTaskJournalRecordInput {
  /** The durable task's id. Must be non-blank. */
  readonly taskId: string;
  /** The epoch's id. Must be non-blank. */
  readonly epochId: string;
  /** The step's id. Must be non-blank. */
  readonly stepId: string;
  /** The key the record is stored under; one record per key. Must be non-blank. */
  readonly idempotencyKey: string;
  /** The step's kind. Part of the record's identity. */
  readonly stepKind: OmegaDurableTaskStepKind;
  /** The step's status. Only the legal transitions are accepted on an existing record. */
  readonly status: OmegaDurableTaskJournalStatus;
  /**
   * The step's input. Part of the record's identity: saving the same key with a different input,
   * task, epoch, step or kind is refused as unsafe replay.
   */
  readonly input?: JsonValue;
  /** The step's result (for `succeeded`). */
  readonly result?: JsonValue;
  /** The failure message (for `failed`). */
  readonly error?: string;
  /** Rollback references for a step that can be compensated. */
  readonly rollbackRefs?: OmegaDurableTaskJournalRollbackRefs;
  /** Free-form JSON stored on the record. */
  readonly metadata?: JsonObject;
  /** Record id. Defaults to `dtjr-` plus a hash of the record's identity; an update keeps the first id. */
  readonly recordId?: string;
  /** When the record was created (ISO-8601). Defaults to `updatedAt`; an update keeps the first value. */
  readonly createdAt?: string;
  /** When the record last changed (ISO-8601). Defaults to `createdAt`, else now. */
  readonly updatedAt?: string;
}

export interface OmegaDurableTaskJournalRecord extends OmegaDurableTaskJournalRecordInput {
  readonly protocol: typeof OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL;
  readonly recordId: string;
  /** Stable over task/epoch/step/idempotency key/kind/input. Conflicts indicate unsafe replay. */
  readonly identityFingerprint: string;
  /** Stable over the status/result/error/rollback payload, excluding wall-clock timestamps. */
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Which journal records `list` returns. Every field is an exact-match filter; all must match. */
export interface OmegaDurableTaskJournalFilter {
  /** Only this task's records. */
  readonly taskId?: string;
  /** Only this epoch's records. */
  readonly epochId?: string;
  /** Only this step's records. */
  readonly stepId?: string;
  /** Only the record stored under this key. */
  readonly idempotencyKey?: string;
  /** Only steps of this kind. */
  readonly stepKind?: OmegaDurableTaskStepKind;
  /** Only records in this status. */
  readonly status?: OmegaDurableTaskJournalStatus;
  /** Keep only the last `limit` matching records (ordered by `createdAt`). 0 returns none. */
  readonly limit?: number;
}

/**
 * Where durable-task steps are journaled. Built-in stores: `InMemoryOmegaDurableTaskJournalStore`,
 * `FileOmegaDurableTaskJournalStore` (one JSON file, locked) and `SqliteOmegaDurableTaskJournalStore`.
 */
export interface OmegaDurableTaskJournalStore {
  /**
   * Save a record under its idempotency key. A new key is stored; an existing key is updated only
   * by a legal status transition with the same identity. Throws on an identity conflict or an
   * illegal transition; saving the identical record again returns the stored one.
   */
  save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord>;
  /** The record stored under this key, if any. */
  get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined>;
  /** Records matching the filter, ordered by `createdAt`, then task, epoch and step id. */
  list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]>;
}

interface OmegaDurableTaskJournalStorePayload {
  readonly version: 1;
  readonly records: readonly OmegaDurableTaskJournalRecord[];
}

/** A journal kept in process memory; lost when the process exits. For tests and single-run tools. */
export class InMemoryOmegaDurableTaskJournalStore implements OmegaDurableTaskJournalStore {
  private readonly records = new Map<string, OmegaDurableTaskJournalRecord>();

  async save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    const record = normalizeOmegaDurableTaskJournalRecord(input);
    const current = this.records.get(record.idempotencyKey);
    const next = mergeOmegaDurableTaskJournalRecord(current, record);
    this.records.set(next.idempotencyKey, next);
    return next;
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    return this.records.get(idempotencyKey);
  }

  async list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]> {
    return filterOmegaDurableTaskJournalRecords(Array.from(this.records.values()), filter);
  }
}

/**
 * A journal kept in one JSON file. Every call takes a file lock, and writes go to a temporary file
 * that is renamed into place, so concurrent processes and crashes cannot corrupt it. A missing file
 * reads as an empty journal.
 */
export class FileOmegaDurableTaskJournalStore implements OmegaDurableTaskJournalStore {
  /** @param filePath the journal file; its directory is created on the first save. */
  constructor(private readonly filePath: string) {}

  async save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    return withFileStoreLock(this.filePath, "durable task journal store", async () => {
      const payload = await this.readUnlocked();
      const record = normalizeOmegaDurableTaskJournalRecord(input);
      const records = new Map(payload.records.map((item) => [item.idempotencyKey, item]));
      const current = records.get(record.idempotencyKey);
      const next = mergeOmegaDurableTaskJournalRecord(current, record);
      records.set(next.idempotencyKey, next);
      await this.writeUnlocked({ version: 1, records: sortedOmegaDurableTaskJournalRecords(Array.from(records.values())) });
      return next;
    });
  }

  async get(idempotencyKey: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    return withFileStoreLock(this.filePath, "durable task journal store", async () => {
      return (await this.readUnlocked()).records.find((record) => record.idempotencyKey === idempotencyKey);
    });
  }

  async list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]> {
    return withFileStoreLock(this.filePath, "durable task journal store", async () => {
      return filterOmegaDurableTaskJournalRecords((await this.readUnlocked()).records, filter);
    });
  }

  private async readUnlocked(): Promise<OmegaDurableTaskJournalStorePayload> {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as unknown;
      const source = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.records)
          ? raw.records
          : [];
      const records = new Map<string, OmegaDurableTaskJournalRecord>();
      for (const item of source) {
        if (!isOmegaDurableTaskJournalRecordLike(item)) continue;
        const record = normalizeOmegaDurableTaskJournalRecord(item);
        const current = records.get(record.idempotencyKey);
        records.set(record.idempotencyKey, mergeOmegaDurableTaskJournalRecord(current, record));
      }
      return { version: 1, records: sortedOmegaDurableTaskJournalRecords(Array.from(records.values())) };
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      return { version: 1, records: [] };
    }
  }

  private async writeUnlocked(payload: OmegaDurableTaskJournalStorePayload): Promise<void> {
    const resolvedPath = path.resolve(this.filePath);
    await mkdir(path.dirname(resolvedPath), { recursive: true });
    const tmpPath = `${resolvedPath}.${process.pid}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify({
      version: 1,
      records: payload.records.map(omegaDurableTaskJournalRecordToJson)
    }, null, 2)}\n`, "utf8");
    await rename(tmpPath, resolvedPath);
  }
}

export function createOmegaDurableTaskJournalRecord(
  input: OmegaDurableTaskJournalRecordInput
): OmegaDurableTaskJournalRecord {
  const inputField = ownField(input, "input"), metadataField = ownField(input, "metadata"), resultField = ownField(input, "result");
  const at = optionalText(ownField(input, "updatedAt")) ?? optionalText(ownField(input, "createdAt")) ?? nowIso();
  const createdAt = optionalText(ownField(input, "createdAt")) ?? at;
  const normalizedInput = inputField !== undefined ? cleanObject(inputField) : undefined;
  const rollbackRefs = normalizeRollbackRefs(ownField(input, "rollbackRefs"));
  const metadata = metadataField !== undefined ? cleanObject<JsonObject>(metadataField) : undefined;
  const identityShape = durableTaskJournalIdentityShape({
    taskId: requiredText(input.taskId, "taskId"),
    epochId: requiredText(input.epochId, "epochId"),
    stepId: requiredText(input.stepId, "stepId"),
    idempotencyKey: requiredText(input.idempotencyKey, "idempotencyKey"),
    stepKind: normalizeStepKind(input.stepKind),
    ...(normalizedInput !== undefined ? { input: normalizedInput } : {})
  });
  const identityFingerprint = stableFingerprint(identityShape);
  const shape = cleanObject<JsonObject>({
    protocol: OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL,
    ...identityShape,
    status: normalizeJournalStatus(input.status),
    result: resultField !== undefined ? cleanObject(resultField) : undefined,
    error: optionalText(ownField(input, "error")),
    rollbackRefs,
    metadata
  });
  const fingerprint = stableFingerprint(shape);
  return cleanObject<OmegaDurableTaskJournalRecord>({
    ...(shape as unknown as OmegaDurableTaskJournalRecordInput),
    protocol: OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL,
    recordId: optionalText(ownField(input, "recordId")) ?? `dtjr-${identityFingerprint.slice(0, 16)}`,
    identityFingerprint,
    fingerprint,
    createdAt,
    updatedAt: at
  });
}

export function omegaDurableTaskJournalRecordToJson(
  record: OmegaDurableTaskJournalRecord
): OmegaDurableTaskJournalRecord {
  return cleanObject<OmegaDurableTaskJournalRecord>({
    protocol: OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL,
    recordId: record.recordId,
    taskId: record.taskId,
    epochId: record.epochId,
    stepId: record.stepId,
    idempotencyKey: record.idempotencyKey,
    stepKind: record.stepKind,
    status: record.status,
    input: ownField(record, "input"),
    result: ownField(record, "result"),
    error: ownField(record, "error"),
    rollbackRefs: ownField(record, "rollbackRefs"),
    metadata: ownField(record, "metadata"),
    identityFingerprint: record.identityFingerprint,
    fingerprint: record.fingerprint,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  });
}

export function filterOmegaDurableTaskJournalRecords(
  records: readonly OmegaDurableTaskJournalRecord[],
  filter: OmegaDurableTaskJournalFilter = {}
): OmegaDurableTaskJournalRecord[] {
  const filtered = sortedOmegaDurableTaskJournalRecords(records).filter((record) => {
    if (ownField(filter, "taskId") !== undefined && record.taskId !== ownField(filter, "taskId")) return false;
    if (ownField(filter, "epochId") !== undefined && record.epochId !== ownField(filter, "epochId")) return false;
    if (ownField(filter, "stepId") !== undefined && record.stepId !== ownField(filter, "stepId")) return false;
    if (ownField(filter, "idempotencyKey") !== undefined && record.idempotencyKey !== ownField(filter, "idempotencyKey")) return false;
    if (ownField(filter, "stepKind") !== undefined && record.stepKind !== ownField(filter, "stepKind")) return false;
    if (ownField(filter, "status") !== undefined && record.status !== ownField(filter, "status")) return false;
    return true;
  });
  if (ownField(filter, "limit") === undefined) return filtered;
  const limit = Math.max(0, Math.floor(ownField(filter, "limit")!));
  return limit === 0 ? [] : filtered.slice(-limit);
}

export function isOmegaDurableTaskJournalRecord(value: unknown): value is OmegaDurableTaskJournalRecord {
  return isOmegaDurableTaskJournalRecordLike(value)
    && value.protocol === OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL
    && typeof value.identityFingerprint === "string"
    && typeof value.fingerprint === "string";
}

export function normalizeOmegaDurableTaskJournalRecord(
  input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord
): OmegaDurableTaskJournalRecord {
  const record = createOmegaDurableTaskJournalRecord(input);
  if (isOmegaDurableTaskJournalRecord(input)) {
    if (input.identityFingerprint !== record.identityFingerprint) {
      throw new Error(
        `Omega durable-task journal record identity fingerprint mismatch for ${input.idempotencyKey}: expected ${record.identityFingerprint}, received ${input.identityFingerprint}.`
      );
    }
    if (input.fingerprint !== record.fingerprint) {
      throw new Error(
        `Omega durable-task journal record fingerprint mismatch for ${input.idempotencyKey}: expected ${record.fingerprint}, received ${input.fingerprint}.`
      );
    }
  }
  return omegaDurableTaskJournalRecordToJson(record);
}

export function mergeOmegaDurableTaskJournalRecord(
  current: OmegaDurableTaskJournalRecord | undefined,
  next: OmegaDurableTaskJournalRecord
): OmegaDurableTaskJournalRecord {
  if (current === undefined) {
    return next;
  }
  if (current.identityFingerprint !== next.identityFingerprint) {
    throw new Error(
      `Omega durable-task journal identity conflict for ${next.idempotencyKey}: existing identity ${current.identityFingerprint} differs from ${next.identityFingerprint}.`
    );
  }
  if (current.fingerprint === next.fingerprint) {
    return current;
  }
  const retryingPreExecutionMediaDenial =
    current.status === "failed" &&
    (current.metadata?.providerToolResultMediaDenied === true || isSuspendedToolCall(current.metadata)) &&
    next.status === "started";
  // A workflow tool step's pause (workflow-tool-node-journal.ts) is claimed again by compare-and-swap on its claim id: the
  // new claim names the claim it read, so a blind or stale re-claim, or a second concurrent one, is refused. The journal
  // stores in this tree (in-memory, file, SQLite and the run journal) merge inside their own lock or transaction, so the
  // swap is atomic in each.
  const reclaimingToolNodePause = current.status === "failed" && next.status === "started" && current.metadata?.workflowToolNodePause === true;
  if (reclaimingToolNodePause) {
    const read = next.metadata?.journalReclaimOf;
    if (typeof read !== "string" || read !== current.metadata?.journalClaimId) {
      throw new Error(
        `Omega durable-task journal transition conflict for ${next.idempotencyKey}: a paused step is claimed again only by the claim it read.`
      );
    }
  }
  if (isLegalJournalTransition(current.status, next.status) || retryingPreExecutionMediaDenial || isStepClaimTakeover(current, next) || reclaimingToolNodePause) {
    return {
      ...next,
      recordId: current.recordId,
      createdAt: current.createdAt
    };
  }
  throw new Error(
    `Omega durable-task journal transition conflict for ${next.idempotencyKey}: cannot replace ${current.status} with ${next.status}.`
  );
}

function sortedOmegaDurableTaskJournalRecords(
  records: readonly OmegaDurableTaskJournalRecord[]
): OmegaDurableTaskJournalRecord[] {
  return [...records].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt)
    || a.taskId.localeCompare(b.taskId)
    || a.epochId.localeCompare(b.epochId)
    || a.stepId.localeCompare(b.stepId)
    || a.idempotencyKey.localeCompare(b.idempotencyKey)
  );
}

/**
 * A `started` record may be replaced by another `started` record only when the new record carries a claim that
 * names the claim it takes over (or the current record has no claim and the new one names none). Two drivers that
 * read the same record then cannot both take it: the second names a claim that is no longer the current one.
 */
function isStepClaimTakeover(current: OmegaDurableTaskJournalRecord, next: OmegaDurableTaskJournalRecord): boolean {
  if (current.status !== "started" || next.status !== "started") return false;
  const nextClaim = omegaDurableTaskStepClaimOf(next.metadata);
  if (nextClaim === undefined) return false;
  const currentClaim = omegaDurableTaskStepClaimOf(current.metadata);
  return currentClaim === undefined ? nextClaim.takesOver === undefined : nextClaim.takesOver === currentClaim.id;
}

/** A call that paused the run with a ToolSuspension (tool-suspension.ts): its resumed run may claim the step again. */
export function isSuspendedToolCall(metadata: JsonObject | undefined): boolean {
  const state = metadata !== undefined && Object.hasOwn(metadata, "toolSuspension") ? metadata.toolSuspension : undefined;
  return typeof state === "object" && state !== null && !Array.isArray(state);
}

function isLegalJournalTransition(
  current: OmegaDurableTaskJournalStatus,
  next: OmegaDurableTaskJournalStatus
): boolean {
  if (current === "started" && (next === "succeeded" || next === "failed")) return true;
  if (current === "succeeded" && next === "compensated") return true;
  return false;
}

function durableTaskJournalIdentityShape(input: {
  readonly taskId: string;
  readonly epochId: string;
  readonly stepId: string;
  readonly idempotencyKey: string;
  readonly stepKind: OmegaDurableTaskStepKind;
  readonly input?: JsonValue;
}): JsonObject {
  return cleanObject<JsonObject>({
    taskId: input.taskId,
    epochId: input.epochId,
    stepId: input.stepId,
    idempotencyKey: input.idempotencyKey,
    stepKind: input.stepKind,
    input: input.input
  });
}

function normalizeRollbackRefs(
  refs: OmegaDurableTaskJournalRollbackRefs | undefined
): OmegaDurableTaskJournalRollbackRefs | undefined {
  if (refs === undefined) return undefined;
  return cleanObject<OmegaDurableTaskJournalRollbackRefs>({
    rollbackBundleId: optionalText(ownField(refs, "rollbackBundleId")),
    rollbackSnapshotId: optionalText(ownField(refs, "rollbackSnapshotId")),
    memoryRecordIds: ownField(refs, "memoryRecordIds") !== undefined ? uniqueStrings(ownField(refs, "memoryRecordIds")!) : undefined
  });
}

function isOmegaDurableTaskJournalRecordLike(value: unknown): value is OmegaDurableTaskJournalRecord {
  return isJsonObject(value)
    && value.protocol === OMEGA_DURABLE_TASK_JOURNAL_RECORD_PROTOCOL
    && typeof value.recordId === "string"
    && typeof value.taskId === "string"
    && typeof value.epochId === "string"
    && typeof value.stepId === "string"
    && typeof value.idempotencyKey === "string"
    && isStepKind(value.stepKind)
    && isJournalStatus(value.status)
    && typeof value.createdAt === "string"
    && typeof value.updatedAt === "string"
    && (ownField(value, "input") === undefined || isJsonValue(ownField(value, "input")))
    && (ownField(value, "result") === undefined || isJsonValue(ownField(value, "result")))
    && (ownField(value, "error") === undefined || typeof ownField(value, "error") === "string")
    && (ownField(value, "rollbackRefs") === undefined || isRollbackRefs(ownField(value, "rollbackRefs")))
    && (ownField(value, "metadata") === undefined || isJsonObject(ownField(value, "metadata")));
}

function isRollbackRefs(value: unknown): value is OmegaDurableTaskJournalRollbackRefs {
  return isJsonObject(value)
    && (ownField(value, "rollbackBundleId") === undefined || typeof ownField(value, "rollbackBundleId") === "string")
    && (ownField(value, "rollbackSnapshotId") === undefined || typeof ownField(value, "rollbackSnapshotId") === "string")
    && (ownField(value, "memoryRecordIds") === undefined || (Array.isArray(ownField(value, "memoryRecordIds")) && (ownField(value, "memoryRecordIds") as unknown[]).every((id) => typeof id === "string")));
}

function normalizeStepKind(kind: OmegaDurableTaskStepKind): OmegaDurableTaskStepKind {
  if (!isStepKind(kind)) {
    throw new Error(`Omega durable-task journal requires a valid stepKind.`);
  }
  return kind;
}

function normalizeJournalStatus(status: OmegaDurableTaskJournalStatus): OmegaDurableTaskJournalStatus {
  if (!isJournalStatus(status)) {
    throw new Error(`Omega durable-task journal requires a valid status.`);
  }
  return status;
}

function isStepKind(value: unknown): value is OmegaDurableTaskStepKind {
  return value === "compute" || value === "activity" || value === "memory_write";
}

function isJournalStatus(value: unknown): value is OmegaDurableTaskJournalStatus {
  return value === "started" || value === "succeeded" || value === "failed" || value === "compensated";
}

function requiredText(value: string, field: string): string {
  const trimmed = optionalText(value);
  if (trimmed === undefined) {
    throw new Error(`Omega durable-task journal requires a non-empty ${field}.`);
  }
  return trimmed;
}

function optionalText(value: string | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))).sort();
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, cleanObject(item)])
  ) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return Number.isFinite(value as number) || typeof value !== "number";
  }
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isJsonObject(value) && Object.values(value).every(isJsonValue);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "./own-fields.js";
