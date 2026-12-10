// Phase 12C.2 — Flagship Work Agent — the reconciliation receipt (data category verification story).
//
// A data task's deliverable (a transform/analysis output) must carry evidence that its NUMBERS
// reconcile against the inputs — executed, not asserted. This mirrors `./citation-binding.ts`: a versioned
// contract, a fail-closed `reconcile()` that runs its checks against the ACTUAL bytes of content-addressed
// datasets in a real ArtifactFS (CSV/JSONL via `./dataset-parsing.ts`; check evaluators in
// `./reconciliation-checks.ts`), and an execution-grade reality oracle so the data contract's quorum runs
// over receipts, not opinion. Tolerance is explicit: absent a declared tolerance, numeric equality is
// EXACT (never a silent epsilon).
//
// Consumes the artifact + reality public surfaces; modifies neither.

import {
  createArtifactRef,
  type ArtifactRef,
  type ArtifactRefKind,
  type GroundTruthCheckInput,
  type GroundTruthOracleKind,
  type GroundTruthTrustTier
} from "../../harness-os-contracts.js";
import type { ArtifactFS } from "../../harness-os-artifact-fs.js";
import type {
  RealityOracleInput,
  RealityOracleRunContext,
  RealityOracleRunResult
} from "../reality/index.js";
import {
  createInProcessReconciliationExecutor,
  isDatasetParseError,
  type DatasetFormat,
  type DatasetRow,
  type ReconciliationExecutor
} from "./dataset-parsing.js";
import { runCheck } from "./reconciliation-checks.js";

/** Protocol tag stamped on every {@link ReconciliationReceipt} (versioned from day one). */
export const OMEGA_RECONCILIATION_RECEIPT_PROTOCOL = "omega-reconciliation-receipt/v1" as const;

const SHA256_HEX = /^[0-9a-f]{64}$/;
function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value.trim());
}

// ── Contract ────────────────────────────────────────────────────────────────────

/** A content-addressed dataset (input or output). `artifactHash` is its ArtifactFS sha256 address. */
export interface DatasetRef {
  /** Logical name checks reference (e.g. "input", "output"). */
  readonly name: string;
  readonly artifactHash: string;
  readonly format: DatasetFormat;
  readonly artifactKind?: ArtifactRefKind;
}

export type AggregateOp = "sum" | "count" | "min" | "max" | "mean";

/** A row-count check: the dataset's row count equals a literal OR another dataset's row count. */
export interface RowCountCheckSpec {
  readonly id: string;
  readonly kind: "row_count";
  readonly dataset: string;
  readonly expected?: number;
  readonly equalsDataset?: string;
  readonly description?: string;
}

/** An aggregate-equality check: an aggregate over a column equals a literal OR another dataset's aggregate. */
export interface AggregateEqualityCheckSpec {
  readonly id: string;
  readonly kind: "aggregate_equality";
  readonly dataset: string;
  readonly column: string;
  readonly op: AggregateOp;
  readonly expected?: number;
  readonly equals?: { readonly dataset: string; readonly column?: string; readonly op?: AggregateOp };
  /** Explicit absolute tolerance. Absent ⇒ EXACT equality (never a silent epsilon). */
  readonly tolerance?: number;
  readonly description?: string;
}

/** A bounded invariant over one dataset (no arbitrary expression evaluation). */
export type InvariantSpec =
  | { readonly type: "non_null"; readonly column: string }
  | { readonly type: "unique"; readonly column: string }
  | { readonly type: "in_set"; readonly column: string; readonly allowed: readonly string[] }
  | { readonly type: "row_count_positive" };

export interface InvariantCheckSpec {
  readonly id: string;
  readonly kind: "invariant";
  readonly dataset: string;
  readonly invariant: InvariantSpec;
  readonly description?: string;
}

export type ReconciliationCheckSpec = RowCountCheckSpec | AggregateEqualityCheckSpec | InvariantCheckSpec;

/** A reconciliation spec: the source datasets, the produced output, and the executed checks. */
export interface ReconciliationSpec {
  readonly inputs: readonly DatasetRef[];
  readonly output: DatasetRef;
  readonly checks: readonly ReconciliationCheckSpec[];
}

/** One executed check's evidence: what was expected, what was observed, and whether it reconciled. */
export interface ReconciliationCheckResult {
  readonly id: string;
  readonly kind: ReconciliationCheckSpec["kind"];
  readonly description: string;
  readonly expected: number | string | null;
  readonly observed: number | string | null;
  readonly tolerance?: number;
  readonly delta?: number;
  readonly passed: boolean;
}

/** Why a check could not be executed (a structural/verification problem, distinct from a check that ran and failed). */
export type ReconciliationRefusalCode =
  | "artifact_not_archived" // a dataset's content address is missing/corrupt/malformed in the store
  | "unsupported_format" // a dataset declares a format the executor cannot parse
  | "unparseable" // a dataset's bytes are malformed for its declared format
  | "unknown_dataset" // a check references a dataset name not in the spec
  | "invalid_column"; // a check references a column absent from the dataset, or non-numeric under an aggregate

export interface ReconciliationRefusal {
  readonly code: ReconciliationRefusalCode;
  readonly checkId?: string;
  readonly datasetName?: string;
  readonly detail: string;
}

/** The receipt: fail-closed, never thrown for a data problem. `ok` iff no refusals AND every check passed. */
export interface ReconciliationReceipt {
  readonly protocol: typeof OMEGA_RECONCILIATION_RECEIPT_PROTOCOL;
  readonly ok: boolean;
  readonly checks: readonly ReconciliationCheckResult[];
  readonly refusals: readonly ReconciliationRefusal[];
}

/** Structural-misuse error (construction strict; the reconciliation itself is fail-closed-as-result). */
export type ReconciliationErrorCode = "invalid_spec" | "invalid_store" | "invalid_oracle_config";

export class ReconciliationError extends Error {
  readonly code: ReconciliationErrorCode;
  readonly detail?: unknown;
  constructor(code: ReconciliationErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "ReconciliationError";
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

/** Narrowing guard for {@link ReconciliationError}. */
export function isReconciliationError(value: unknown, code?: ReconciliationErrorCode): value is ReconciliationError {
  return value instanceof ReconciliationError && (code === undefined || value.code === code);
}

/** Build a real, content-addressed {@link ArtifactRef} for a dataset (for store verification/reads). */
export function datasetArtifactRef(ref: DatasetRef): ArtifactRef {
  return createArtifactRef({ id: ref.name, kind: ref.artifactKind ?? "dataset", sha256: ref.artifactHash });
}

// ── Reconcile ─────────────────────────────────────────────────────────────────────

/**
 * Execute a reconciliation spec's checks against the real stored datasets. Fail-closed: a dataset whose
 * artifact is missing/corrupt/malformed, an unsupported/unparseable format, or a check that references an
 * unknown dataset/column is a typed {@link ReconciliationRefusal}; a check that runs but does not reconcile
 * is a `passed:false` result carrying the delta (evidence, not a refusal). Structural misuse throws
 * {@link ReconciliationError}. `executor` defaults to the in-process CSV/JSONL parser.
 */
export async function reconcile(
  spec: ReconciliationSpec,
  store: ArtifactFS,
  executor: ReconciliationExecutor = createInProcessReconciliationExecutor()
): Promise<ReconciliationReceipt> {
  if (spec === null || typeof spec !== "object" || !Array.isArray(spec.checks) || !Array.isArray(spec.inputs)) {
    throw new ReconciliationError("invalid_spec", "spec must be an object with inputs[] and checks[].");
  }
  if (spec.output === null || typeof spec.output !== "object" || typeof spec.output.name !== "string") {
    throw new ReconciliationError("invalid_spec", "spec.output must be a dataset ref with a name.");
  }
  if (store === null || typeof store !== "object" || typeof store.verify !== "function" || typeof store.get !== "function") {
    throw new ReconciliationError("invalid_store", "store must be an ArtifactFS with verify() + get().");
  }
  if (spec.checks.length === 0) {
    throw new ReconciliationError("invalid_spec", "spec.checks must be non-empty (nothing to reconcile).");
  }

  const refs = new Map<string, DatasetRef>();
  for (const ref of [...spec.inputs, spec.output]) {
    if (typeof ref?.name !== "string" || ref.name.trim().length === 0) {
      throw new ReconciliationError("invalid_spec", "every dataset ref needs a non-empty name.");
    }
    refs.set(ref.name, ref);
  }

  const refusals: ReconciliationRefusal[] = [];
  // Load each dataset's rows once (or record a refusal); checks then run over the loaded rows.
  const loaded = new Map<string, readonly DatasetRow[]>();
  for (const [name, ref] of refs) {
    const rows = await loadDataset(ref, store, executor, refusals);
    if (rows !== undefined) loaded.set(name, rows);
  }

  const checks: ReconciliationCheckResult[] = [];
  for (const check of spec.checks) {
    const outcome = runCheck(check, loaded, refusals);
    if (outcome !== undefined) checks.push(outcome);
  }

  const allPassed = checks.every((c) => c.passed);
  return {
    protocol: OMEGA_RECONCILIATION_RECEIPT_PROTOCOL,
    ok: refusals.length === 0 && allPassed,
    checks,
    refusals
  };
}

/** Read + parse one dataset, fail-closed; records a refusal and returns undefined on any failure. */
async function loadDataset(
  ref: DatasetRef,
  store: ArtifactFS,
  executor: ReconciliationExecutor,
  refusals: ReconciliationRefusal[]
): Promise<readonly DatasetRow[] | undefined> {
  if (!isSha256Hex(ref.artifactHash) || (await store.verify(datasetArtifactRef(ref))).status !== "verified") {
    refusals.push({
      code: "artifact_not_archived",
      datasetName: ref.name,
      detail: `dataset "${ref.name}" content address ${ref.artifactHash} is not archived in the store.`
    });
    return undefined;
  }
  try {
    const bytes = await store.get(datasetArtifactRef(ref));
    return executor.parse(bytes, ref.format);
  } catch (error) {
    if (isDatasetParseError(error)) {
      refusals.push({ code: error.code, datasetName: ref.name, detail: `dataset "${ref.name}": ${error.message}` });
      return undefined;
    }
    refusals.push({ code: "artifact_not_archived", datasetName: ref.name, detail: `dataset "${ref.name}" read failed: ${String(error)}` });
    return undefined;
  }
}

// ── Reality-kernel oracle seam ───────────────────────────────────────────────────

/** Config for {@link createReconciliationOracle}. `specOf` derives the spec from the run context. */
export interface ReconciliationOracleConfig {
  readonly store: ArtifactFS;
  readonly specOf: (ctx: RealityOracleRunContext) => ReconciliationSpec | undefined;
  readonly executor?: ReconciliationExecutor;
  readonly id?: string;
  /** Oracle kind. Default `"execution"` — computing over real dataset bytes is execution-grade. */
  readonly kind?: GroundTruthOracleKind;
  /** Trust tier. Default `"strong"`. */
  readonly trustTier?: GroundTruthTrustTier;
}

/**
 * Author a reality-kernel oracle that PASSES iff a data deliverable reconciles against its inputs. Returns
 * a plain {@link RealityOracleInput} the caller registers on a `RealityHarness` (never mutates reality).
 */
export function createReconciliationOracle(config: ReconciliationOracleConfig): RealityOracleInput {
  if (config === null || typeof config !== "object" || typeof config.store?.verify !== "function") {
    throw new ReconciliationError("invalid_store", "createReconciliationOracle needs a store with verify().");
  }
  if (typeof config.specOf !== "function") {
    throw new ReconciliationError("invalid_oracle_config", "createReconciliationOracle needs a specOf function.");
  }
  const id = config.id?.trim() && config.id.trim().length > 0 ? config.id.trim() : "reconciliation-oracle";
  const kind: GroundTruthOracleKind = config.kind ?? "execution";
  const trustTier: GroundTruthTrustTier = config.trustTier ?? "strong";
  const executor = config.executor ?? createInProcessReconciliationExecutor();

  return {
    id,
    kind,
    trustTier,
    independent: true,
    role: "verifier",
    run: async (ctx: RealityOracleRunContext): Promise<RealityOracleRunResult> => {
      const spec = config.specOf(ctx);
      if (spec === undefined) {
        return {
          checks: [{ id: `${id}:reconcile`, status: "skipped", assertions: ["no reconciliation spec for this subject"], oracleKind: kind, trustTier, summary: "reconciliation oracle had nothing to run" }]
        };
      }
      const receipt = await reconcile(spec, config.store, executor);
      return reconciliationRunResult(id, kind, trustTier, receipt);
    }
  };
}

/** Map a {@link ReconciliationReceipt} into the reality-kernel check/evidence shape a receipt expects. */
export function reconciliationRunResult(
  id: string,
  kind: GroundTruthOracleKind,
  trustTier: GroundTruthTrustTier,
  receipt: ReconciliationReceipt
): RealityOracleRunResult {
  const checks: GroundTruthCheckInput[] = receipt.checks.map((c) => ({
    id: `${id}:${c.id}`,
    status: c.passed ? "passed" : "failed",
    assertions: [c.description],
    oracleKind: kind,
    trustTier,
    summary: `${c.kind}: expected=${String(c.expected)} observed=${String(c.observed)}${c.delta !== undefined ? ` delta=${c.delta}` : ""}${c.tolerance !== undefined ? ` tol=${c.tolerance}` : ""}`,
    metadata: { kind: c.kind, expected: c.expected, observed: c.observed, delta: c.delta ?? null, tolerance: c.tolerance ?? null, passed: c.passed }
  }));
  for (const [i, r] of receipt.refusals.entries()) {
    checks.push({
      id: `${id}:refusal-${i}`,
      status: "failed",
      assertions: [r.detail],
      oracleKind: kind,
      trustTier,
      summary: `refusal: ${r.code}`,
      metadata: { code: r.code, checkId: r.checkId ?? null, datasetName: r.datasetName ?? null }
    });
  }
  if (checks.length === 0) {
    checks.push({ id: `${id}:reconcile`, status: "oracle_insufficient", assertions: ["reconciliation produced no checks"], oracleKind: kind, trustTier });
  }
  return { checks };
}
