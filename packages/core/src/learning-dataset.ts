import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  attributeRun,
  extractMemoryReadsFromTrace,
  extractRouteDecisionsFromTrace,
  extractSkillAdapterUsesFromTrace,
  isCausalAttribution,
  type OmegaCausalAttribution
} from "./causal-attribution.js";
import { withFileStoreLock } from "./file-store-lock.js";
import { createId } from "./id.js";
import {
  buildLearningGenealogy,
  isLearningGenealogy,
  type OmegaLearningGenealogy
} from "./learning-genealogy.js";
import type { LearningExperience } from "./learning.js";
import type { OmegaNegativeLearningEntry } from "./negative-learning-store.js";
import type { OmegaSelfLearningLoopReceipt } from "./self-learning-loop.js";
import type { JsonObject, JsonValue, RunOutput, TraceEvent } from "./types.js";

/**
 * Protocol tag stamped on every weak-task dataset row. A "weak task" is a task
 * the agent measurably got wrong: a failed eval/judge case that carries a
 * correction. These rows are the on-ramp to a model-learning substrate -- they
 * preserve the labeled (input, correction, failed-judge, evidence) signal that
 * otherwise vanishes into prose memory, in a shape that can be exported for
 * training/distillation.
 */
export const OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL = "omega-weak-task-dataset-row/v0";

export type OmegaWeakTaskJudgeKind = string;

export interface OmegaWeakTaskFailedJudge {
  readonly kind: OmegaWeakTaskJudgeKind;
  readonly reason: string;
  readonly id?: string;
  readonly score?: number;
  readonly required?: boolean;
}

export interface OmegaWeakTaskDatasetRow {
  readonly protocol: typeof OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL;
  readonly rowId: string;
  readonly fingerprint: string;
  readonly createdAt: string;
  readonly capability: string;
  readonly judgeKind: OmegaWeakTaskJudgeKind;
  readonly taskInput: string;
  readonly correction: string;
  readonly failedJudge: OmegaWeakTaskFailedJudge;
  readonly evidenceRefs: readonly string[];
  readonly sourceExperienceId: string;
  readonly causalAttribution?: OmegaCausalAttribution;
  readonly learningGenealogy?: OmegaLearningGenealogy;
  readonly metadata?: JsonObject;
}

export interface OmegaWeakTaskDatasetRowOptions {
  readonly createdAt?: string;
  readonly source?: string;
  readonly runOutput?: RunOutput;
  readonly traceEvents?: readonly TraceEvent[];
  readonly attributedAt?: string;
  readonly learningGenealogyReceipts?: readonly OmegaSelfLearningLoopReceipt[];
  readonly learningGenealogyNegativeEntries?: readonly OmegaNegativeLearningEntry[];
  readonly metadata?: JsonObject;
}

/**
 * Map emitted learning experiences to trainable weak-task rows. Only failed,
 * correction-bearing experiences become rows -- a passed experience carries a
 * `lesson` and no failed judge, which is not a weak-task signal. The guard here
 * is intentional: even if a caller emits passed cases (e.g. via
 * `includePassedCases`), they cannot produce malformed rows.
 */
export function weakTaskDatasetRowsFromLearningExperiences(
  experiences: readonly LearningExperience[],
  options: OmegaWeakTaskDatasetRowOptions = {}
): OmegaWeakTaskDatasetRow[] {
  const rows: OmegaWeakTaskDatasetRow[] = [];
  for (const experience of experiences) {
    const row = weakTaskDatasetRowFromLearningExperience(experience, options);
    if (row !== undefined) {
      rows.push(row);
    }
  }
  return rows;
}

export function weakTaskDatasetRowFromLearningExperience(
  experience: LearningExperience,
  options: OmegaWeakTaskDatasetRowOptions = {}
): OmegaWeakTaskDatasetRow | undefined {
  const correction = optionalText(experience.correction);
  if (correction === undefined || experience.outcome === "succeeded") {
    return undefined;
  }

  const metadata = experience.metadata ?? {};
  const failedJudge = firstFailedJudge(metadata.failedJudges);
  if (failedJudge === undefined) {
    return undefined;
  }

  const capability = optionalText(stringValue(metadata.suiteId))
    ?? optionalText(stringValue(metadata.agentId))
    ?? optionalText(stringValue(metadata.workflowId))
    ?? optionalText(experience.source)
    ?? "unknown";
  // Full inputs are training data: preserve even empty strings and meaningful whitespace.
  const taskInput = stringValue(metadata.taskInput)
    ?? optionalText(stringValue(metadata.inputPreview)) ?? optionalText(experience.summary) ?? "";
  const evidenceRefs = uniqueStrings(experience.evidenceRefs ?? []);
  const sourceExperienceId = weakTaskSourceExperienceId(experience, metadata);
  const createdAt = optionalText(options.createdAt) ?? new Date().toISOString();
  const causalAttribution = causalAttributionFromLearningTrace(experience, metadata, options, createdAt);
  const learningGenealogy = learningGenealogyFromLearningInputs(metadata, options);

  const fingerprint = stableWeakTaskFingerprint({
    protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
    sourceExperienceId,
    capability,
    judgeKind: failedJudge.kind,
    taskInput,
    correction,
    failedJudge: cleanObject({
      kind: failedJudge.kind,
      reason: failedJudge.reason,
      id: failedJudge.id,
      score: failedJudge.score,
      required: failedJudge.required
    }) as JsonValue,
    evidenceRefs
  });

  return cleanObject({
    protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
    rowId: `wtd-${fingerprint.slice(0, 16)}`,
    fingerprint,
    createdAt,
    capability,
    judgeKind: failedJudge.kind,
    taskInput,
    correction,
    failedJudge: cleanObject({
      kind: failedJudge.kind,
      reason: failedJudge.reason,
      id: failedJudge.id,
      score: failedJudge.score,
      required: failedJudge.required
    }),
    evidenceRefs,
    sourceExperienceId,
    causalAttribution,
    learningGenealogy,
    metadata: weakTaskRowMetadata(experience, metadata, options)
  }) as unknown as OmegaWeakTaskDatasetRow;
}

export function weakTaskDatasetRowToJson(row: OmegaWeakTaskDatasetRow): OmegaWeakTaskDatasetRow {
  return cleanObject({
    protocol: row.protocol,
    rowId: row.rowId,
    fingerprint: row.fingerprint,
    createdAt: row.createdAt,
    capability: row.capability,
    judgeKind: row.judgeKind,
    taskInput: row.taskInput,
    correction: row.correction,
    failedJudge: cleanObject({
      kind: row.failedJudge.kind,
      reason: row.failedJudge.reason,
      id: row.failedJudge.id,
      score: row.failedJudge.score,
      required: row.failedJudge.required
    }),
    evidenceRefs: [...row.evidenceRefs],
    sourceExperienceId: row.sourceExperienceId,
    causalAttribution: row.causalAttribution,
    learningGenealogy: row.learningGenealogy,
    metadata: row.metadata
  }) as unknown as OmegaWeakTaskDatasetRow;
}

export function isOmegaWeakTaskDatasetRow(value: unknown): value is OmegaWeakTaskDatasetRow {
  return isJsonObject(value)
    && value.protocol === OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL
    && typeof value.rowId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.createdAt === "string"
    && typeof value.capability === "string"
    && typeof value.judgeKind === "string"
    && typeof value.taskInput === "string"
    && typeof value.correction === "string"
    && isJsonObject(value.failedJudge)
    && typeof (value.failedJudge as JsonObject).kind === "string"
    && typeof (value.failedJudge as JsonObject).reason === "string"
    && Array.isArray(value.evidenceRefs)
    && value.evidenceRefs.every((ref) => typeof ref === "string")
    && typeof value.sourceExperienceId === "string"
    && (value.causalAttribution === undefined || isCausalAttribution(value.causalAttribution))
    && (value.learningGenealogy === undefined || isLearningGenealogy(value.learningGenealogy))
    && (value.metadata === undefined || isJsonObject(value.metadata));
}

export function summarizeOmegaWeakTaskDatasetRow(row: OmegaWeakTaskDatasetRow): JsonObject {
  return cleanObject({
    protocol: row.protocol,
    rowId: row.rowId,
    fingerprint: row.fingerprint,
    capability: row.capability,
    judgeKind: row.judgeKind,
    correctionPreview: previewWeakTaskText(row.correction),
    taskInputPreview: previewWeakTaskText(row.taskInput),
    failedJudgeReasonPreview: previewWeakTaskText(row.failedJudge.reason),
    evidenceRefs: [...row.evidenceRefs],
    sourceExperienceId: row.sourceExperienceId,
    causalAttributionFingerprint: row.causalAttribution?.fingerprint,
    topCausalCandidateId: row.causalAttribution?.candidates[0]?.id,
    learningGenealogyFingerprint: row.learningGenealogy?.fingerprint
  });
}

export interface OmegaWeakTaskDatasetRowFilter {
  readonly capability?: string;
  readonly judgeKind?: string;
  readonly limit?: number;
}

export interface WeakTaskDatasetStore {
  save(row: OmegaWeakTaskDatasetRow): Promise<OmegaWeakTaskDatasetRow>;
  get(fingerprint: string): Promise<OmegaWeakTaskDatasetRow | undefined>;
  list(filter?: OmegaWeakTaskDatasetRowFilter): Promise<OmegaWeakTaskDatasetRow[]>;
}

export class InMemoryWeakTaskDatasetStore implements WeakTaskDatasetStore {
  private readonly rows = new Map<string, OmegaWeakTaskDatasetRow>();

  async save(row: OmegaWeakTaskDatasetRow): Promise<OmegaWeakTaskDatasetRow> {
    const normalized = weakTaskDatasetRowToJson(assertWeakTaskDatasetRow(row));
    const current = this.rows.get(normalized.fingerprint);
    if (current !== undefined) {
      return current;
    }
    this.rows.set(normalized.fingerprint, normalized);
    return normalized;
  }

  async get(fingerprint: string): Promise<OmegaWeakTaskDatasetRow | undefined> {
    return this.rows.get(fingerprint);
  }

  async list(filter?: OmegaWeakTaskDatasetRowFilter): Promise<OmegaWeakTaskDatasetRow[]> {
    return filterWeakTaskDatasetRows(Array.from(this.rows.values()), filter);
  }
}

interface WeakTaskDatasetStorePayload {
  readonly version: 1;
  readonly protocol: typeof OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL;
  readonly rows: readonly OmegaWeakTaskDatasetRow[];
}

export class FileWeakTaskDatasetStore implements WeakTaskDatasetStore {
  private rows = new Map<string, OmegaWeakTaskDatasetRow>();

  constructor(private readonly filePath: string) {}

  async save(row: OmegaWeakTaskDatasetRow): Promise<OmegaWeakTaskDatasetRow> {
    return withFileStoreLock(this.filePath, "weak-task dataset store", async () => {
      this.rows = await this.readRows();
      const normalized = weakTaskDatasetRowToJson(assertWeakTaskDatasetRow(row));
      const current = this.rows.get(normalized.fingerprint);
      if (current !== undefined) {
        return current;
      }
      this.rows.set(normalized.fingerprint, normalized);
      await this.flush();
      return normalized;
    });
  }

  async get(fingerprint: string): Promise<OmegaWeakTaskDatasetRow | undefined> {
    const rows = await this.readRows();
    return rows.get(fingerprint);
  }

  async list(filter?: OmegaWeakTaskDatasetRowFilter): Promise<OmegaWeakTaskDatasetRow[]> {
    const rows = await this.readRows();
    return filterWeakTaskDatasetRows(Array.from(rows.values()), filter);
  }

  private async readRows(): Promise<Map<string, OmegaWeakTaskDatasetRow>> {
    const next = new Map<string, OmegaWeakTaskDatasetRow>();
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const rows = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.rows)
          ? raw.rows
          : [];
      for (const row of rows.filter(isOmegaWeakTaskDatasetRow).map(weakTaskDatasetRowToJson)) {
        if (!next.has(row.fingerprint)) {
          next.set(row.fingerprint, row);
        }
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    return next;
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${createId("weak_task_dataset_tmp")}.tmp`;
    const payload: WeakTaskDatasetStorePayload = {
      version: 1,
      protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
      rows: sortedWeakTaskDatasetRows(Array.from(this.rows.values())).map(weakTaskDatasetRowToJson)
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

/**
 * Newline-delimited JSON export for trainable use: exactly one JSON object per
 * line, no trailing blank line. `split("\n").filter(Boolean).length` equals
 * `rows.length`.
 */
export function weakTaskDatasetToJsonl(rows: readonly OmegaWeakTaskDatasetRow[]): string {
  return sortedWeakTaskDatasetRows(rows)
    .map((row) => JSON.stringify(weakTaskDatasetRowToJson(row)))
    .join("\n");
}

export function filterWeakTaskDatasetRows(
  rows: readonly OmegaWeakTaskDatasetRow[],
  filter: OmegaWeakTaskDatasetRowFilter = {}
): OmegaWeakTaskDatasetRow[] {
  const filtered = sortedWeakTaskDatasetRows(rows).filter((row) => {
    if (filter.capability !== undefined && row.capability !== filter.capability) return false;
    if (filter.judgeKind !== undefined && row.judgeKind !== filter.judgeKind) return false;
    return true;
  });
  if (filter.limit === undefined) {
    return filtered;
  }
  const limit = Math.max(0, Math.floor(filter.limit));
  return limit === 0 ? [] : filtered.slice(-limit);
}

function assertWeakTaskDatasetRow(row: OmegaWeakTaskDatasetRow): OmegaWeakTaskDatasetRow {
  if (!isOmegaWeakTaskDatasetRow(row)) {
    throw new Error("Unsupported Omega weak-task dataset row.");
  }
  return row;
}

function sortedWeakTaskDatasetRows<T extends OmegaWeakTaskDatasetRow>(rows: readonly T[]): T[] {
  return [...rows].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return left.createdAt.localeCompare(right.createdAt);
    return left.rowId.localeCompare(right.rowId);
  });
}

function weakTaskSourceExperienceId(experience: LearningExperience, metadata: JsonObject): string {
  const evalRunId = optionalText(stringValue(metadata.sourceEvalRunId));
  const workflowEvalRunId = optionalText(stringValue(metadata.sourceWorkflowEvalRunId));
  const caseId = optionalText(stringValue(metadata.caseId));
  if (evalRunId !== undefined && caseId !== undefined) {
    return `${evalRunId}:${caseId}`;
  }
  if (workflowEvalRunId !== undefined && caseId !== undefined) {
    return `${workflowEvalRunId}:${caseId}`;
  }
  return `exp-${stableWeakTaskFingerprint({
    kind: experience.kind,
    summary: experience.summary,
    correction: experience.correction ?? null,
    source: experience.source ?? null,
    evidenceRefs: uniqueStrings(experience.evidenceRefs ?? [])
  }).slice(0, 24)}`;
}

function weakTaskRowMetadata(
  experience: LearningExperience,
  metadata: JsonObject,
  options: OmegaWeakTaskDatasetRowOptions
): JsonObject | undefined {
  const merged = cleanObject({
    experienceKind: experience.kind,
    outcome: experience.outcome,
    sourceKind: stringValue(metadata.sourceKind),
    caseId: stringValue(metadata.caseId),
    score: numberValue(metadata.score),
    source: optionalText(options.source) ?? optionalText(experience.source),
    ...(options.metadata ?? {})
  }) as JsonObject;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function causalAttributionFromLearningTrace(
  experience: LearningExperience,
  metadata: JsonObject,
  options: OmegaWeakTaskDatasetRowOptions,
  createdAt: string
): OmegaCausalAttribution | undefined {
  const traceEvents = traceEventsFromJsonValue(metadata.traceEvents)
    ?? (options.traceEvents !== undefined ? [...options.traceEvents] : undefined);
  if (traceEvents === undefined || traceEvents.length === 0) {
    return undefined;
  }

  const output = runOutputFromJsonValue(metadata.runOutput)
    ?? (options.runOutput !== undefined ? options.runOutput : undefined)
    ?? minimalRunOutputFromTraceMetadata(experience, metadata, traceEvents);
  if (output === undefined) {
    return undefined;
  }

  return attributeRun({
    output,
    attributedAt: optionalText(options.attributedAt) ?? createdAt,
    memoryReads: extractMemoryReadsFromTrace(traceEvents),
    skillAdapterUses: extractSkillAdapterUsesFromTrace(traceEvents),
    routeDecisions: extractRouteDecisionsFromTrace(traceEvents),
    traceEvents,
    metadata: cleanObject({
      sourceExperienceId: weakTaskSourceExperienceId(experience, metadata),
      sourceKind: stringValue(metadata.sourceKind),
      caseId: stringValue(metadata.caseId)
    })
  });
}

function learningGenealogyFromLearningInputs(
  metadata: JsonObject,
  options: OmegaWeakTaskDatasetRowOptions
): OmegaLearningGenealogy | undefined {
  const receipts = selfLearningLoopReceiptsFromJsonValue(metadata.learningGenealogyReceipts)
    ?? selfLearningLoopReceiptsFromJsonValue(metadata.selfLearningLoopReceipts)
    ?? (options.learningGenealogyReceipts !== undefined ? [...options.learningGenealogyReceipts] : undefined);
  const negativeEntries = negativeLearningEntriesFromJsonValue(metadata.learningGenealogyNegativeEntries)
    ?? negativeLearningEntriesFromJsonValue(metadata.negativeLearningEntries)
    ?? (options.learningGenealogyNegativeEntries !== undefined ? [...options.learningGenealogyNegativeEntries] : undefined);

  if ((receipts === undefined || receipts.length === 0) && (negativeEntries === undefined || negativeEntries.length === 0)) {
    return undefined;
  }

  return buildLearningGenealogy({
    receipts: receipts ?? [],
    ...(negativeEntries !== undefined ? { negativeEntries } : {})
  });
}

function firstFailedJudge(value: JsonValue | undefined): OmegaWeakTaskFailedJudge | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  for (const entry of value) {
    if (!isJsonObject(entry)) {
      continue;
    }
    const kind = optionalText(stringValue(entry.kind));
    if (kind === undefined) {
      continue;
    }
    const reason = optionalText(stringValue(entry.reason)) ?? "";
    return cleanObject({
      kind,
      reason,
      id: optionalText(stringValue(entry.id)),
      score: numberValue(entry.score),
      required: booleanJsonValue(entry.required)
    }) as unknown as OmegaWeakTaskFailedJudge;
  }
  return undefined;
}

function previewWeakTaskText(value: string, max = 160): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

function stableWeakTaskFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableWeakTaskJson(value)).digest("hex");
}

function stableWeakTaskJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableWeakTaskJson(item)).join(",")}]`;
  }
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableWeakTaskJson(value[key]!)}`).join(",")}}`;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanJsonValue(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function traceEventsFromJsonValue(value: JsonValue | undefined): TraceEvent[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const events: TraceEvent[] = [];
  for (const item of value) {
    if (isTraceEventValue(item)) {
      events.push(item);
    }
  }
  return events.length > 0 ? events : undefined;
}

function isTraceEventValue(value: unknown): value is TraceEvent {
  return isJsonObject(value)
    && typeof value.id === "string"
    && typeof value.traceId === "string"
    && typeof value.runId === "string"
    && typeof value.kind === "string"
    && typeof value.timestamp === "string"
    && isJsonObject(value.data);
}

function runOutputFromJsonValue(value: JsonValue | undefined): RunOutput | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  if (
    typeof value.id !== "string"
    || typeof value.agentId !== "string"
    || typeof value.sessionId !== "string"
    || typeof value.traceId !== "string"
    || (!Array.isArray(value.messages))
    || (!Array.isArray(value.toolResults))
    || (!Array.isArray(value.learningItems))
    || (!Array.isArray(value.memoriesWritten))
    || (typeof value.content !== "string" && !Array.isArray(value.content))
  ) {
    return undefined;
  }
  return value as unknown as RunOutput;
}

function minimalRunOutputFromTraceMetadata(
  experience: LearningExperience,
  metadata: JsonObject,
  traceEvents: readonly TraceEvent[]
): RunOutput | undefined {
  const firstEvent = traceEvents[0];
  const runId = optionalText(stringValue(metadata.runId)) ?? firstEvent?.runId;
  const traceId = optionalText(stringValue(metadata.traceId)) ?? firstEvent?.traceId;
  if (runId === undefined || traceId === undefined) {
    return undefined;
  }
  return {
    id: runId,
    agentId: optionalText(stringValue(metadata.agentId)) ?? "unknown",
    sessionId: optionalText(stringValue(metadata.sessionId)) ?? runId,
    content: optionalText(stringValue(metadata.outputPreview)) ?? experience.summary,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId
  };
}

function selfLearningLoopReceiptsFromJsonValue(value: JsonValue | undefined): OmegaSelfLearningLoopReceipt[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const receipts: OmegaSelfLearningLoopReceipt[] = [];
  for (const item of value) {
    if (isSelfLearningLoopReceiptValue(item)) {
      receipts.push(item);
    }
  }
  return receipts.length > 0 ? receipts : undefined;
}

function isSelfLearningLoopReceiptValue(value: unknown): value is OmegaSelfLearningLoopReceipt {
  if (!isJsonObject(value) || !isJsonObject(value.readiness) || !isJsonObject(value.provenance)) {
    return false;
  }
  return value.protocol === "omega-self-learning-loop/v0"
    && typeof value.loopId === "string"
    && typeof value.fingerprint === "string"
    && typeof value.at === "string"
    && typeof value.stage === "string"
    && typeof value.outcome === "string"
    && typeof value.baseModel === "string"
    && typeof value.readiness.readyForTraining === "boolean"
    && typeof value.readiness.selectedRowCount === "number"
    && Array.isArray(value.readiness.readyCapabilities)
    && value.readiness.readyCapabilities.every((capability) => typeof capability === "string")
    && typeof value.provenance.cohortFingerprint === "string"
    && typeof value.provenance.rollbackModelId === "string";
}

function negativeLearningEntriesFromJsonValue(value: JsonValue | undefined): OmegaNegativeLearningEntry[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries: OmegaNegativeLearningEntry[] = [];
  for (const item of value) {
    if (isNegativeLearningEntryValue(item)) {
      entries.push(item);
    }
  }
  return entries.length > 0 ? entries : undefined;
}

function isNegativeLearningEntryValue(value: unknown): value is OmegaNegativeLearningEntry {
  return isJsonObject(value)
    && typeof value.entryId === "string"
    && typeof value.key === "string"
    && typeof value.recordedAt === "string"
    && typeof value.cohortFingerprint === "string"
    && typeof value.baseModel === "string"
    && typeof value.gateDecision === "string"
    && Array.isArray(value.regressionReasons)
    && value.regressionReasons.every((reason) => typeof reason === "string");
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}
import { parseJsonOfFile } from "@omega/memory/json-fault";
