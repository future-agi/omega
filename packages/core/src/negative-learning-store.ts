import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { withFileStoreLock } from "./file-store-lock.js";
import type { OmegaAdaptationMode } from "./adaptation-selector.js";
import type { OmegaAdaptationPromotionDecision } from "./adaptation-promotion-gate.js";
import type { OmegaSelfLearningLoopReceipt } from "./self-learning-loop.js";
import type { JsonObject } from "./types.js";

/**
 * `omega-negative-learning-store/v0` is step 8 of the closed self-learning loop
 * (the model-learning doctrine): archive REJECTED / failed adaptation
 * candidates so the loop never rediscovers — and re-trains — a known-bad update.
 *
 * The loop already proves no-forgetting before promotion (the anti-forgetting promotion gate); this
 * store is the loop's long-term memory of FAILURE. When a loop run is rejected by the gate, the
 * caller archives an {@link OmegaNegativeLearningEntry} here. Before spending compute on a future
 * candidate, the loop computes the SAME deterministic skip-key for what it is ABOUT to try and asks
 * {@link OmegaNegativeLearningStore.shouldSkip}; if a known-bad attempt matches, the loop skips it.
 *
 * Why the key is `(cohortFingerprint, baseModel)` and NOT the candidate model id: a real fine-tune
 * trainer mints a FRESH candidate id every run, so keying on the candidate id would never match a
 * future attempt and the whole guard would silently no-op. The cohort fingerprint is — per the loop
 * — a pure function of the curated rows + policy, so the SAME weak-task evidence + base model
 * reproduces the SAME key (→ skip the known-bad update), while NEW evidence changes the cohort →
 * a new key → a retry is correctly ALLOWED. Both fields are known to the loop BEFORE training (the
 * cohort is built at loop step 2, `baseModel` is an input), so the prospective skip-check is cheap.
 *
 * The gate thresholds (maxRegressions / minNetImprovement) are recorded as audit context but are
 * deliberately kept OUT of the key for v0: a later deliberate loosening of the gate should not be
 * silently blocked by an archived rejection that was measured under stricter thresholds.
 *
 * Append-only (follows the audit-log-store pattern): identical attempts archived at different times
 * are distinct entries — we never dedup — so the ledger is a faithful history of every known-bad
 * idea. Both implementations are missing-file-tolerant on load and flush via tmp+rename.
 */
export const OMEGA_NEGATIVE_LEARNING_STORE_VERSION = 1 as const;

/**
 * The deterministic skip-key inputs. The loop builds this from what it knows BEFORE training; a
 * rejected receipt yields the same inputs after the fact (see {@link negativeLearningKeyFromReceipt}).
 */
export interface OmegaNegativeLearningKeyInput {
  /** Fingerprint of the curated cohort the rejected candidate was trained from. */
  readonly cohortFingerprint: string;
  /** Base model the rejected candidate was adapted from (the rollback target). */
  readonly baseModel: string;
  /** Adaptation mode, only when actually known. Omitted (not `undefined`) when unknown so the */
  /** record-time key and the prospective key agree. */
  readonly adaptationMode?: OmegaAdaptationMode;
}

/**
 * One archived known-bad attempt: what was tried (cohort + candidate + mode), the gate's verdict,
 * the regression reasons, and when it was recorded. `key` is the deterministic skip-key.
 */
export interface OmegaNegativeLearningEntry {
  readonly entryId: string;
  readonly key: string;
  readonly recordedAt: string;
  /** Cohort the rejected candidate was trained from (the stable part of the key). */
  readonly cohortFingerprint: string;
  /** Base model the candidate was adapted from. */
  readonly baseModel: string;
  /** The trained candidate that was rejected — audit only (a fresh id every real run). */
  readonly candidateModelId?: string;
  /** The trainer that produced the rejected candidate, if known — audit only. */
  readonly trainer?: string;
  /** The adaptation mode, if the caller knew it. Part of the key only when present. */
  readonly adaptationMode?: OmegaAdaptationMode;
  /** The gate decision that rejected this candidate (always `reject` for an archived entry). */
  readonly gateDecision: OmegaAdaptationPromotionDecision;
  /** Why the gate rejected it (regression / insufficient net-improvement reasons). */
  readonly regressionReasons: readonly string[];
  /** Audit context: the gate thresholds the rejection was measured under (NOT part of the key). */
  readonly maxRegressions?: number;
  readonly minNetImprovement?: number;
  /** Free-form provenance (e.g. the source loop id / fingerprint). */
  readonly metadata?: JsonObject;
}

export interface OmegaNegativeLearningRecordInput {
  readonly cohortFingerprint: string;
  readonly baseModel: string;
  readonly candidateModelId?: string;
  readonly trainer?: string;
  readonly adaptationMode?: OmegaAdaptationMode;
  readonly gateDecision?: OmegaAdaptationPromotionDecision;
  readonly regressionReasons?: readonly string[];
  readonly maxRegressions?: number;
  readonly minNetImprovement?: number;
  readonly metadata?: JsonObject;
  /** Override the ledger timestamp (defaults to now). Useful for deterministic tests. */
  readonly recordedAt?: string;
}

export interface OmegaNegativeLearningFilter {
  readonly key?: string;
  readonly cohortFingerprint?: string;
  readonly baseModel?: string;
  readonly adaptationMode?: OmegaAdaptationMode;
  /** Cap the number of entries returned (most-recent first). */
  readonly limit?: number;
}

export interface OmegaNegativeLearningStore {
  /** Append a known-bad attempt. Append-only — identical attempts are distinct entries. */
  record(input: OmegaNegativeLearningRecordInput): Promise<OmegaNegativeLearningEntry>;
  /** True iff any archived entry carries this exact skip-key. */
  has(key: string): Promise<boolean>;
  /**
   * True iff a future candidate with this skip-key is already known to be bad and should be skipped.
   * Accepts the key directly or the key inputs (so the loop can pass what it knows pre-training).
   */
  shouldSkip(candidateKey: string | OmegaNegativeLearningKeyInput): Promise<boolean>;
  list(filter?: OmegaNegativeLearningFilter): Promise<OmegaNegativeLearningEntry[]>;
}

interface OmegaNegativeLearningPayload {
  readonly version: typeof OMEGA_NEGATIVE_LEARNING_STORE_VERSION;
  readonly entries: readonly OmegaNegativeLearningEntry[];
}

/**
 * The single, canonical skip-key builder. EVERY key — record-time and prospective — must flow
 * through here so a rejected receipt and a future attempt with the same evidence produce byte-equal
 * keys. The key is a stable, sorted-field stringification of the key-relevant inputs only; the
 * adaptation mode participates ONLY when present (omitted, not stringified as `undefined`).
 */
export function negativeLearningKey(input: OmegaNegativeLearningKeyInput): string {
  const cohortFingerprint = requireText(input.cohortFingerprint, "cohortFingerprint");
  const baseModel = requireText(input.baseModel, "baseModel");
  const shape: Record<string, string> = { baseModel, cohortFingerprint };
  if (input.adaptationMode !== undefined) {
    shape.adaptationMode = input.adaptationMode;
  }
  return Object.keys(shape)
    .sort()
    .map((field) => `${field}=${shape[field]}`)
    .join(" ");
}

/**
 * Compute the deterministic skip-key for a rejected loop receipt. Pure: the same receipt always
 * yields the same key, and it equals the key the loop would build prospectively from the same
 * cohort + base model. The adaptation mode is omitted because the loop receipt does not (yet)
 * carry one — keep both sides symmetric rather than fabricating a mode.
 */
export function negativeLearningKeyFromReceipt(receipt: OmegaSelfLearningLoopReceipt): string {
  return negativeLearningKey({
    cohortFingerprint: receipt.provenance.cohortFingerprint,
    baseModel: receipt.baseModel
  });
}

/**
 * Build a record input from a rejected loop receipt so the stored entry's key flows through the
 * SAME builder as {@link negativeLearningKeyFromReceipt}. The caller should only archive receipts
 * the gate actually rejected (`outcome === "rejected"`); the governed early aborts (not-ready /
 * empty-train-split / empty-holdout) produced no candidate and should stay retryable.
 */
export function negativeLearningRecordFromReceipt(
  receipt: OmegaSelfLearningLoopReceipt,
  options: { readonly recordedAt?: string; readonly metadata?: JsonObject } = {}
): OmegaNegativeLearningRecordInput {
  return cleanObject<OmegaNegativeLearningRecordInput>({
    cohortFingerprint: receipt.provenance.cohortFingerprint,
    baseModel: receipt.baseModel,
    candidateModelId: receipt.candidateModelId,
    trainer: receipt.trainerResult?.trainerId,
    gateDecision: receipt.decision ?? "reject",
    regressionReasons: receipt.gate?.reasons ?? receipt.reasons,
    // The loop's gate summary surfaces the comparison, not the thresholds it was measured under;
    // they stay out of the key for v0 regardless, so omitting them here is faithful.
    metadata: cleanObject({
      loopId: receipt.loopId,
      loopFingerprint: receipt.fingerprint,
      ...(options.metadata ?? {})
    }),
    recordedAt: options.recordedAt
  });
}

export function makeNegativeLearningEntry(
  input: OmegaNegativeLearningRecordInput,
  index: number
): OmegaNegativeLearningEntry {
  const cohortFingerprint = requireText(input.cohortFingerprint, "cohortFingerprint");
  const baseModel = requireText(input.baseModel, "baseModel");
  const key = negativeLearningKey({
    cohortFingerprint,
    baseModel,
    ...(input.adaptationMode !== undefined ? { adaptationMode: input.adaptationMode } : {})
  });
  const recordedAt = input.recordedAt ?? new Date().toISOString();
  // Append-position id keeps the ledger immutable + reproducible across reloads (append-only).
  const entryId = `neg-${String(index).padStart(12, "0")}-${shortKeyHash(key)}`;
  return cleanObject<OmegaNegativeLearningEntry>({
    entryId,
    key,
    recordedAt,
    cohortFingerprint,
    baseModel,
    candidateModelId: optionalText(input.candidateModelId),
    trainer: optionalText(input.trainer),
    adaptationMode: input.adaptationMode,
    gateDecision: input.gateDecision ?? "reject",
    regressionReasons: input.regressionReasons !== undefined ? [...input.regressionReasons] : [],
    maxRegressions: input.maxRegressions,
    minNetImprovement: input.minNetImprovement,
    metadata: input.metadata
  });
}

function entryMatchesFilter(entry: OmegaNegativeLearningEntry, filter?: OmegaNegativeLearningFilter): boolean {
  if (!filter) {
    return true;
  }
  if (filter.key !== undefined && entry.key !== filter.key) return false;
  if (filter.cohortFingerprint !== undefined && entry.cohortFingerprint !== filter.cohortFingerprint) return false;
  if (filter.baseModel !== undefined && entry.baseModel !== filter.baseModel) return false;
  if (filter.adaptationMode !== undefined && entry.adaptationMode !== filter.adaptationMode) return false;
  return true;
}

// Most-recent first (by recordedAt, then entryId for stable ties), then capped.
export function selectNegativeLearningEntries(
  entries: readonly OmegaNegativeLearningEntry[],
  filter?: OmegaNegativeLearningFilter
): OmegaNegativeLearningEntry[] {
  const matched = entries
    .filter((entry) => entryMatchesFilter(entry, filter))
    .slice()
    .sort((left, right) => {
      if (left.recordedAt !== right.recordedAt) return left.recordedAt < right.recordedAt ? 1 : -1;
      return left.entryId < right.entryId ? 1 : -1;
    });
  const limit = filter?.limit;
  return limit !== undefined && limit >= 0 ? matched.slice(0, limit) : matched;
}

function resolveKey(candidateKey: string | OmegaNegativeLearningKeyInput): string {
  return typeof candidateKey === "string" ? candidateKey : negativeLearningKey(candidateKey);
}

export class InMemoryOmegaNegativeLearningStore implements OmegaNegativeLearningStore {
  private readonly entries: OmegaNegativeLearningEntry[] = [];

  async record(input: OmegaNegativeLearningRecordInput): Promise<OmegaNegativeLearningEntry> {
    const entry = makeNegativeLearningEntry(input, this.entries.length);
    this.entries.push(entry);
    return entry;
  }

  async has(key: string): Promise<boolean> {
    return this.entries.some((entry) => entry.key === key);
  }

  async shouldSkip(candidateKey: string | OmegaNegativeLearningKeyInput): Promise<boolean> {
    return this.has(resolveKey(candidateKey));
  }

  async list(filter?: OmegaNegativeLearningFilter): Promise<OmegaNegativeLearningEntry[]> {
    return selectNegativeLearningEntries(this.entries, filter);
  }
}

/**
 * Keeps entries in one JSON file. A read returns the file's current contents; `record` takes `<filePath>.lock`, reads
 * the file again inside it and rewrites it, so entries recorded through other stores or processes are kept.
 */
export class FileOmegaNegativeLearningStore implements OmegaNegativeLearningStore {
  private loaded = false;
  private entries: OmegaNegativeLearningEntry[] = [];

  constructor(private readonly filePath: string) {}

  async record(input: OmegaNegativeLearningRecordInput): Promise<OmegaNegativeLearningEntry> {
    return withFileStoreLock(this.filePath, "negative learning store", async () => {
      this.loaded = false; // read the file again inside the lock, so an entry another store or process saved is kept
      await this.load();
      const entry = makeNegativeLearningEntry(input, this.entries.length);
      this.entries.push(entry);
      await this.flush();
      return entry;
    });
  }

  async has(key: string): Promise<boolean> {
    const view = await this.freshView();
    return view.entries.some((entry) => entry.key === key);
  }

  async shouldSkip(candidateKey: string | OmegaNegativeLearningKeyInput): Promise<boolean> {
    return this.has(resolveKey(candidateKey));
  }

  async list(filter?: OmegaNegativeLearningFilter): Promise<OmegaNegativeLearningEntry[]> {
    const view = await this.freshView();
    return selectNegativeLearningEntries(view.entries, filter);
  }

  /** A copy of this store that reads the file afresh; a read uses it, so it cannot replace what a save in progress writes. */
  private async freshView(): Promise<this> {
    const view: this = Object.create(this) as this;
    view.loaded = false;
    await view.load();
    return view;
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const records = Array.isArray(raw)
        ? raw
        : isJsonObject(raw) && Array.isArray(raw.entries)
          ? raw.entries
          : [];
      this.entries = records.filter(isOmegaNegativeLearningEntry);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
    }
    this.loaded = true;
  }

  private async flush(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload: OmegaNegativeLearningPayload = {
      version: OMEGA_NEGATIVE_LEARNING_STORE_VERSION,
      entries: this.entries
    };
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await rename(tmpPath, this.filePath);
  }
}

export function isOmegaNegativeLearningEntry(value: unknown): value is OmegaNegativeLearningEntry {
  return (
    isJsonObject(value) &&
    typeof value.entryId === "string" &&
    typeof value.key === "string" &&
    typeof value.recordedAt === "string" &&
    typeof value.cohortFingerprint === "string" &&
    typeof value.baseModel === "string" &&
    (value.gateDecision === "promote" || value.gateDecision === "reject") &&
    Array.isArray(value.regressionReasons) &&
    value.regressionReasons.every((reason) => typeof reason === "string")
  );
}

function requireText(value: string, field: string): string {
  const text = value?.trim();
  if (!text) {
    throw new Error(`OmegaNegativeLearningStore requires a non-empty ${field}.`);
  }
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text ? text : undefined;
}

function shortKeyHash(key: string): string {
  let hash = 0x811c9dc5 >>> 0;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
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

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";
