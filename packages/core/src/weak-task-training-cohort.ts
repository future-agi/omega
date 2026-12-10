import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import { OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL, weakTaskDatasetRowsFromLearningExperiences } from "./learning-dataset.js";
import type { OmegaWeakTaskDatasetRow, OmegaWeakTaskDatasetRowOptions } from "./learning-dataset.js";
import type { LearningExperience } from "./learning.js";
import type { CuriosityWeakTaskSeed } from "./curiosity.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-weak-task-training-cohort/v0` is the curation step between collecting weak-task
 * rows and a selective model-improvement pass — the heart of Omega's model-learning layer.
 *
 * The learning-dataset module turns failed/corrected agent experiences into trainable
 * {@link OmegaWeakTaskDatasetRow}s and exports JSONL. But raw rows are not a training set:
 * they contain exact + near duplicates, rows with no usable correction, and uneven coverage
 * across capabilities. This primitive curates them into a deterministic training COHORT:
 * it drops correction-less rows, de-duplicates (by fingerprint and by capability+task), caps
 * per-capability volume, measures per-capability coverage + readiness, and emits a single
 * `readyForTraining` verdict the model-learning loop can gate on. "Weak tasks create datasets
 * over time and support selective model improvement" needs exactly this selection gate.
 *
 * Pure + deterministic: a function of the rows + policy, fully unit-testable, no model call.
 */
export const OMEGA_WEAK_TASK_TRAINING_COHORT_PROTOCOL = "omega-weak-task-training-cohort/v0" as const;

export const OMEGA_WEAK_TASK_COHORT_DEFAULT_MIN_ROWS_PER_CAPABILITY = 5;
export const OMEGA_WEAK_TASK_COHORT_DEFAULT_MIN_CAPABILITIES_READY = 1;
export const OMEGA_WEAK_TASK_COHORT_DEFAULT_MIN_TOTAL_ROWS = 10;

export interface OmegaWeakTaskTrainingCohortPolicy {
  /** A capability is "ready" once it has at least this many curated rows. Default 5. */
  readonly minRowsPerCapability?: number;
  /** The cohort is training-ready once at least this many capabilities are ready. Default 1. */
  readonly minCapabilitiesReady?: number;
  /** ...and at least this many curated rows total. Default 10. */
  readonly minTotalRows?: number;
  /** Drop rows whose correction is empty/whitespace. Default true. */
  readonly requireCorrection?: boolean;
  /** Optional cap on curated rows kept per capability (most recent by createdAt/rowId kept). */
  readonly maxRowsPerCapability?: number;
}

export interface OmegaWeakTaskCapabilityCoverage {
  readonly capability: string;
  readonly rows: number;
  readonly judgeKinds: readonly string[];
  readonly ready: boolean;
}

export interface OmegaWeakTaskCohortDropCounts {
  readonly noCorrection: number;
  readonly duplicate: number;
  readonly overCap: number;
}

export interface OmegaWeakTaskTrainingCohort {
  readonly protocol: typeof OMEGA_WEAK_TASK_TRAINING_COHORT_PROTOCOL;
  readonly cohortId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly totalInputRows: number;
  readonly selectedRowCount: number;
  readonly droppedCount: number;
  readonly dropped: OmegaWeakTaskCohortDropCounts;
  readonly selectedRowIds: readonly string[];
  readonly capabilities: readonly OmegaWeakTaskCapabilityCoverage[];
  readonly readyCapabilities: readonly string[];
  readonly readyForTraining: boolean;
  readonly reasons: readonly string[];
  readonly metadata?: JsonObject;
}

export interface CuriositySeedException {
  /**
   * Optional placeholder correction text for curiosity-seeded rows. Because curiosity seeds are
   * PROACTIVE (the answer has not yet been produced), the correction field on the generated row
   * would otherwise be empty — causing the row to be dropped when `requireCorrection` is true
   * (the default). Supply a non-empty placeholder (e.g. `"pending"`) to let seeds survive curation
   * while the answer port fills in the real correction later. Default: `""` (empty; dropped by
   * default curation until the loop populates a real correction).
   */
  readonly correctionPlaceholder?: string;
  /**
   * Base ISO timestamp for ordering seed rows. Seeds are sorted by descending `informationGain`
   * (highest-priority gap first) and assigned timestamps at 1 ms intervals starting from this
   * base, so higher-gain seeds sort earlier in the cohort's ascending-createdAt ordering.
   * Default: the cohort's `at` timestamp (or `nowIso()` at call time).
   */
  readonly baseAt?: string;
}

export interface CreateOmegaWeakTaskTrainingCohortInput {
  readonly rows: readonly OmegaWeakTaskDatasetRow[];
  /**
   * Optional curiosity seeds (from `curiosityGoalsToWeakTaskSeeds`) to fold into the cohort
   * alongside reactive failed-eval rows. DEFAULT-OFF: when absent or empty the cohort is
   * byte-identical to today. When supplied, each seed becomes a weak-task row whose `taskInput`
   * is the curiosity question and whose `capability` is the seed's capability. Higher-priority
   * seeds (higher `informationGain`) sort earlier in the cohort. Seeds with no answer yet have
   * `correction: ""` by default and are dropped by the standard curation policy unless
   * `curiosityOptions.correctionPlaceholder` is set or `policy.requireCorrection` is false.
   */
  readonly curiositySeeds?: readonly CuriosityWeakTaskSeed[];
  /** Options controlling how curiosity seeds are converted to rows. */
  readonly curiosityOptions?: CuriositySeedException;
  readonly policy?: OmegaWeakTaskTrainingCohortPolicy;
  readonly at?: string;
  readonly cohortId?: string;
  readonly metadata?: JsonObject;
}

/**
 * Convert curiosity seeds (output of `curiosityGoalsToWeakTaskSeeds`) into weak-task dataset
 * rows that can be folded into a cohort. Pure / deterministic given fixed `baseAt`.
 *
 * Priority mapping: seeds are sorted by descending `informationGain` so the highest-priority
 * gap produces the earliest row (lowest `createdAt`) — the cohort's ascending-createdAt ordering
 * then processes higher-priority seeds first and retains them if dedup drops duplicates.
 *
 * Each generated row has `source: "curiosity"` in its metadata and `judgeKind: "curiosity"`.
 * Its `correction` defaults to empty (the answer port fills it later); pass a non-empty
 * `correctionPlaceholder` to keep the rows in a curation pass that requires corrections.
 */
export function weakTaskRowsFromCuriositySeeds(
  seeds: readonly CuriosityWeakTaskSeed[],
  options: CuriositySeedException = {}
): OmegaWeakTaskDatasetRow[] {
  if (seeds.length === 0) return [];

  const correction = options.correctionPlaceholder ?? "";
  const baseAt = options.baseAt ?? nowIso();

  // Sort descending by informationGain so the highest-priority seed gets the earliest timestamp.
  const sorted = [...seeds].sort((a, b) =>
    b.informationGain - a.informationGain ||
    (a.seedId < b.seedId ? -1 : a.seedId > b.seedId ? 1 : 0)
  );

  // Assign timestamps: index 0 (highest gain) = baseAt, index i = baseAt + i ms.
  const baseMs = new Date(baseAt).getTime();

  return sorted.map((seed, index): OmegaWeakTaskDatasetRow => {
    const createdAt = new Date(baseMs + index).toISOString();
    const fingerprint = stableFingerprint({
      protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
      seedId: seed.seedId,
      source: "curiosity"
    } as JsonValue);
    return cleanObject<OmegaWeakTaskDatasetRow>({
      protocol: OMEGA_WEAK_TASK_DATASET_ROW_PROTOCOL,
      rowId: `cur-wtd-${fingerprint.slice(0, 16)}`,
      fingerprint,
      createdAt,
      capability: seed.capability,
      judgeKind: "curiosity",
      taskInput: seed.taskInput,
      correction,
      failedJudge: {
        kind: "curiosity",
        reason: `Curiosity gap (${seed.gapKind}): expected learning progress ${seed.informationGain.toFixed(4)}.`
      },
      evidenceRefs: [...seed.evidenceRefs],
      sourceExperienceId: seed.goalId,
      metadata: { source: "curiosity", seedId: seed.seedId, informationGain: seed.informationGain, gapKind: seed.gapKind }
    });
  });
}

/** Build a CuriositySeedException, merging caller options with a fallback `baseAt`. */
function buildSeedOptions(options: CuriositySeedException | undefined, fallbackAt: string | undefined): CuriositySeedException {
  const base: CuriositySeedException = {};
  if (options?.correctionPlaceholder !== undefined) {
    return {
      correctionPlaceholder: options.correctionPlaceholder,
      ...(options.baseAt !== undefined
        ? { baseAt: options.baseAt }
        : fallbackAt !== undefined
          ? { baseAt: fallbackAt }
          : {})
    };
  }
  if (options?.baseAt !== undefined) {
    return { baseAt: options.baseAt };
  }
  if (fallbackAt !== undefined) {
    return { baseAt: fallbackAt };
  }
  return base;
}

/**
 * Curate weak-task rows into a deterministic training cohort. Pipeline: drop correction-less
 * rows -> de-duplicate (fingerprint, then capability+normalized-task) -> cap per capability ->
 * measure per-capability coverage/readiness -> compute the `readyForTraining` verdict.
 */
export function createOmegaWeakTaskTrainingCohort(
  input: CreateOmegaWeakTaskTrainingCohortInput
): OmegaWeakTaskTrainingCohort {
  const policy = input.policy ?? {};
  const minRowsPerCapability = Math.max(1, policy.minRowsPerCapability ?? OMEGA_WEAK_TASK_COHORT_DEFAULT_MIN_ROWS_PER_CAPABILITY);
  const minCapabilitiesReady = Math.max(0, policy.minCapabilitiesReady ?? OMEGA_WEAK_TASK_COHORT_DEFAULT_MIN_CAPABILITIES_READY);
  const minTotalRows = Math.max(0, policy.minTotalRows ?? OMEGA_WEAK_TASK_COHORT_DEFAULT_MIN_TOTAL_ROWS);
  const requireCorrection = policy.requireCorrection ?? true;

  // DEFAULT-OFF: when no curiositySeeds are supplied (or the array is empty) the merged set is
  // exactly input.rows — byte-identical behavior.
  const seedRows =
    input.curiositySeeds && input.curiositySeeds.length > 0
      ? weakTaskRowsFromCuriositySeeds(input.curiositySeeds, buildSeedOptions(input.curiosityOptions, input.at))
      : [];
  const allRows: readonly OmegaWeakTaskDatasetRow[] = seedRows.length > 0
    ? [...input.rows, ...seedRows]
    : input.rows;

  // Stable ordering so dedup + cap selection are deterministic.
  const ordered = [...allRows].sort((a, b) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0
  );

  let noCorrection = 0;
  let duplicate = 0;
  const seenFingerprints = new Set<string>();
  const seenTaskKeys = new Set<string>();
  const surviving: OmegaWeakTaskDatasetRow[] = [];

  for (const row of ordered) {
    if (requireCorrection && row.correction.trim().length === 0) {
      noCorrection += 1;
      continue;
    }
    const taskKey = `${row.capability}\u0000${normalizeTask(row.taskInput)}`;
    if (seenFingerprints.has(row.fingerprint) || seenTaskKeys.has(taskKey)) {
      duplicate += 1;
      continue;
    }
    seenFingerprints.add(row.fingerprint);
    seenTaskKeys.add(taskKey);
    surviving.push(row);
  }

  // Per-capability cap: keep the most recent N (ordered ascending, so take the tail).
  let overCap = 0;
  const byCapability = new Map<string, OmegaWeakTaskDatasetRow[]>();
  for (const row of surviving) {
    const list = byCapability.get(row.capability) ?? [];
    list.push(row);
    byCapability.set(row.capability, list);
  }
  const selected: OmegaWeakTaskDatasetRow[] = [];
  for (const [, list] of byCapability) {
    if (policy.maxRowsPerCapability !== undefined && list.length > policy.maxRowsPerCapability) {
      overCap += list.length - policy.maxRowsPerCapability;
      selected.push(...list.slice(list.length - policy.maxRowsPerCapability));
    } else {
      selected.push(...list);
    }
  }

  const capabilities: OmegaWeakTaskCapabilityCoverage[] = [...byCapability.keys()]
    .sort()
    .map((capability) => {
      const rows = selected.filter((row) => row.capability === capability);
      const judgeKinds = [...new Set(rows.map((row) => row.judgeKind))].sort();
      return { capability, rows: rows.length, judgeKinds, ready: rows.length >= minRowsPerCapability };
    });

  const readyCapabilities = capabilities.filter((c) => c.ready).map((c) => c.capability);
  const selectedRowIds = selected.map((row) => row.rowId).sort();
  const readyForTraining = readyCapabilities.length >= minCapabilitiesReady && selectedRowIds.length >= minTotalRows;

  const reasons: string[] = [];
  reasons.push(`${selectedRowIds.length} curated rows across ${capabilities.length} capabilities; ${readyCapabilities.length} ready`);
  if (!readyForTraining) {
    if (readyCapabilities.length < minCapabilitiesReady) {
      reasons.push(`needs ${minCapabilitiesReady} ready capabilities (each >= ${minRowsPerCapability} rows), has ${readyCapabilities.length}`);
    }
    if (selectedRowIds.length < minTotalRows) {
      reasons.push(`needs >= ${minTotalRows} total curated rows, has ${selectedRowIds.length}`);
    }
  }

  const shape = cleanObject({
    protocol: OMEGA_WEAK_TASK_TRAINING_COHORT_PROTOCOL,
    totalInputRows: allRows.length,
    selectedRowCount: selectedRowIds.length,
    droppedCount: noCorrection + duplicate + overCap,
    dropped: { noCorrection, duplicate, overCap },
    selectedRowIds,
    capabilities,
    readyCapabilities,
    readyForTraining,
    reasons,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);

  return cleanObject<OmegaWeakTaskTrainingCohort>({
    ...(shape as JsonObject),
    cohortId: input.cohortId ?? `weak-task-cohort-${fingerprint.slice(0, 16)}`,
    fingerprint,
    at: input.at ?? nowIso()
  });
}

export interface WeakTaskTrainingCohortFromExperiencesOptions {
  readonly row?: OmegaWeakTaskDatasetRowOptions;
  readonly cohort?: Omit<CreateOmegaWeakTaskTrainingCohortInput, "rows">;
}

/**
 * End-to-end bridge: turn raw {@link LearningExperience}s (produced by failed evals /
 * corrections) directly into a curated training cohort, composing the dataset-row mapper
 * with the cohort curator. This is the consumer end of the model-learning chain
 * (eval failure -> learning experience -> weak-task row -> training cohort -> readyForTraining).
 */
export function weakTaskTrainingCohortFromLearningExperiences(
  experiences: readonly LearningExperience[],
  options: WeakTaskTrainingCohortFromExperiencesOptions = {}
): OmegaWeakTaskTrainingCohort {
  const rows = weakTaskDatasetRowsFromLearningExperiences(experiences, options.row ?? {});
  return createOmegaWeakTaskTrainingCohort({ ...(options.cohort ?? {}), rows });
}

export type OmegaTrainingExportFormat = "openai-chat" | "prompt-completion";

export interface WeakTaskTrainingExportOptions {
  /** Output format. "openai-chat" (default) emits {messages:[...]} fine-tune lines. */
  readonly format?: OmegaTrainingExportFormat;
  /** Optional system prompt prepended to each openai-chat example. */
  readonly systemPrompt?: string;
  /** Optional subset of selected row ids to export (e.g. a train split); default = all selected. */
  readonly rowIds?: readonly string[];
}

export interface WeakTaskCohortSplitOptions {
  /** Fraction held out for evaluation, in [0,1]. Default 0.2. */
  readonly holdoutRatio?: number;
}

export interface OmegaWeakTaskCohortSplit {
  readonly holdoutRatio: number;
  readonly trainRowIds: readonly string[];
  readonly holdoutRowIds: readonly string[];
  /** Per-capability train/holdout counts (the split is stratified by capability). */
  readonly byCapability: Record<string, { train: number; holdout: number }>;
}

/**
 * Deterministically split a curated cohort's selected rows into train/holdout, stratified by
 * capability so every capability contributes proportional held-out examples. No RNG: within each
 * capability the rows are sorted by id and the last `floor(count*holdoutRatio)` become holdout, so
 * the same cohort always yields the same split. This is the prerequisite for the model-learning
 * rail's "promote a selective model change only with held-out evals" gate — never train and
 * evaluate on the same rows.
 */
export function weakTaskCohortHoldoutSplit(
  cohort: OmegaWeakTaskTrainingCohort,
  rows: readonly OmegaWeakTaskDatasetRow[],
  options: WeakTaskCohortSplitOptions = {}
): OmegaWeakTaskCohortSplit {
  const holdoutRatio = Math.min(1, Math.max(0, options.holdoutRatio ?? 0.2));
  const byId = new Map(rows.map((row) => [row.rowId, row]));
  const byCapability = new Map<string, string[]>();
  for (const id of cohort.selectedRowIds) {
    const row = byId.get(id);
    if (!row) continue;
    const list = byCapability.get(row.capability) ?? [];
    list.push(id);
    byCapability.set(row.capability, list);
  }
  const trainRowIds: string[] = [];
  const holdoutRowIds: string[] = [];
  const counts: Record<string, { train: number; holdout: number }> = {};
  for (const [capability, ids] of byCapability) {
    const sorted = [...ids].sort();
    const holdoutCount = Math.floor(sorted.length * holdoutRatio);
    const holdout = sorted.slice(sorted.length - holdoutCount);
    const train = sorted.slice(0, sorted.length - holdoutCount);
    holdoutRowIds.push(...holdout);
    trainRowIds.push(...train);
    counts[capability] = { train: train.length, holdout: holdout.length };
  }
  return { holdoutRatio, trainRowIds: trainRowIds.sort(), holdoutRowIds: holdoutRowIds.sort(), byCapability: counts };
}

export interface OmegaWeakTaskTrainingExport {
  readonly format: OmegaTrainingExportFormat;
  readonly rowCount: number;
  /** Newline-delimited JSON, one training example per CURATED (cohort-selected) row. */
  readonly jsonl: string;
}

/**
 * Materialize a curated cohort into an actual training file: JSONL with exactly one example
 * per cohort-selected row (correction-less / duplicate / over-cap rows already excluded by the
 * cohort), in fine-tune-ready format. This is the consumable end of the model-learning chain —
 * eval failure → weak-task row → curated cohort → THIS training export. The supplied `rows`
 * are the source rows the cohort was built from; only those whose id is in `selectedRowIds`
 * (in that order) are emitted, so the export is deterministic and matches the curation gate.
 */
export function weakTaskCohortToTrainingExport(
  cohort: OmegaWeakTaskTrainingCohort,
  rows: readonly OmegaWeakTaskDatasetRow[],
  options: WeakTaskTrainingExportOptions = {}
): OmegaWeakTaskTrainingExport {
  const format = options.format ?? "openai-chat";
  const byId = new Map(rows.map((row) => [row.rowId, row]));
  const idFilter = options.rowIds !== undefined ? new Set(options.rowIds) : undefined;
  const exportIds = idFilter ? cohort.selectedRowIds.filter((id) => idFilter.has(id)) : cohort.selectedRowIds;
  const selected = exportIds
    .map((id) => byId.get(id))
    .filter((row): row is OmegaWeakTaskDatasetRow => row !== undefined);
  const lines = selected.map((row) => {
    if (format === "prompt-completion") {
      return JSON.stringify({ prompt: row.taskInput, completion: row.correction });
    }
    const messages = [
      ...(options.systemPrompt !== undefined ? [{ role: "system", content: options.systemPrompt }] : []),
      { role: "user", content: row.taskInput },
      { role: "assistant", content: row.correction }
    ];
    return JSON.stringify({ messages });
  });
  return { format, rowCount: selected.length, jsonl: lines.join("\n") };
}

export function omegaWeakTaskTrainingCohortToJson(cohort: OmegaWeakTaskTrainingCohort): JsonObject {
  return cleanObject(cohort);
}

export function summarizeOmegaWeakTaskTrainingCohort(cohort: OmegaWeakTaskTrainingCohort): JsonObject {
  return cleanObject({
    protocol: cohort.protocol,
    cohortId: cohort.cohortId,
    totalInputRows: cohort.totalInputRows,
    selectedRowCount: cohort.selectedRowCount,
    droppedCount: cohort.droppedCount,
    readyCapabilities: cohort.readyCapabilities.length,
    readyForTraining: cohort.readyForTraining
  });
}

export function isOmegaWeakTaskTrainingCohort(value: unknown): value is OmegaWeakTaskTrainingCohort {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_WEAK_TASK_TRAINING_COHORT_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    typeof value.readyForTraining === "boolean"
  );
}

export function parseOmegaWeakTaskTrainingCohort(value: unknown): OmegaWeakTaskTrainingCohort {
  if (!isOmegaWeakTaskTrainingCohort(value)) {
    throw new Error("Value is not a valid omega-weak-task-training-cohort/v0 artifact.");
  }
  return value;
}

/** Normalize task text for near-duplicate detection: collapse whitespace + lowercase. */
function normalizeTask(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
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

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
