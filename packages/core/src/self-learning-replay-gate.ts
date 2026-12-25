import { createHash } from "node:crypto";
import { nowIso } from "./id.js";
import type { EvalSuite } from "./evals.js";
import type { OmegaWeakTaskDatasetRow } from "./learning-dataset.js";
import type { JsonObject, JsonValue } from "./types.js";

/**
 * `omega-self-learning-replay-gate/v0` — the DELAYED-REPLAY anti-forgetting gate.
 *
 * The immediate `createOmegaAdaptationPromotionGate` (adaptation-promotion-gate.ts) guards
 * against forgetting within a SINGLE cohort's held-out split.  Slow forgetting across
 * successive loop promotions is a separate, ungated hazard: a candidate can pass the
 * current cohort's held-out check but quietly regress competencies that were promoted in
 * an EARLIER loop.
 *
 * This gate closes that gap.  Before any promote decision is finalised the caller hands it:
 *   1. the candidate's per-task pass/fail results on the CURRENT cohort (same shape as the
 *      immediate gate — taskId → boolean passed);
 *   2. an assembled "replay set" (earlier-promoted cohorts' held-out rows + regression
 *      fixtures from prior loop evidence) — built by `assembleReplaySet`;
 *   3. a DETERMINISTIC, injected evaluator that scores each replay row synchronously.
 *
 * The gate re-evaluates the CANDIDATE against every earlier-competency row in the replay
 * set and promotes ONLY when no earlier competency regresses beyond the allowed threshold.
 *
 * Pure + deterministic: a function of results + replay set + thresholds; no model call,
 * no training, no I/O.  The evaluator is injected so the function is unit-testable without
 * any runtime or model.
 *
 * Deferred loop hook: the one-line integration (`const replayGate = await
 * runOmegaReplayGate(…)` placed after `createOmegaAdaptationPromotionGate` inside
 * `runOmegaSelfLearningLoop`) is deliberately deferred to a serialised follow-up that edits
 * `self-learning-loop.ts` — another team touched that file this session.
 */

export const OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL =
  "omega-self-learning-replay-gate/v0" as const;

// ---------------------------------------------------------------------------
// Evaluator contract — injected, deterministic
// ---------------------------------------------------------------------------

/**
 * A synchronous evaluator that scores a single replay row against the candidate.
 * Returns `{ passed: boolean; score?: number }`.
 * Implementations in tests use deterministic fixed-result maps.
 * The real implementation will run the candidate against the holdout row and judge it.
 */
export type OmegaReplayEvaluator = (
  row: OmegaReplayFixture
) => OmegaReplayEvalResult;

export interface OmegaReplayEvalResult {
  readonly passed: boolean;
  readonly score?: number;
}

// ---------------------------------------------------------------------------
// Replay fixture shapes
// ---------------------------------------------------------------------------

/**
 * A single replay fixture — either a held-out row from a prior promoted cohort or a
 * regression fixture derived from a captured `EvalSuite` (via `createRegressionSuiteFromEvalResult`
 * or `createRegressionSuiteFromTraceEvents` in regression.ts).  The fixture carries
 * enough provenance for the receipt to be auditable.
 */
export interface OmegaReplayFixture {
  /** Stable per-fixture id (unique across the whole replay store). */
  readonly fixtureId: string;
  /**
   * The capability cluster this fixture guards (e.g. "tool-calling", "math-reasoning").
   * Fixtures from the same capability are reported together in the gate receipt.
   */
  readonly capability: string;
  /**
   * Human-readable label for the task being protected (the held-out task input or a
   * short description of the regression scenario).
   */
  readonly label: string;
  /**
   * Provenance kind:
   *   - "holdout-row"      — directly from a prior cohort's held-out split
   *   - "regression-suite" — converted from a captured EvalSuite via regression.ts
   */
  readonly kind: "holdout-row" | "regression-suite";
  /**
   * Loop iteration or cohort id this fixture came from.  Used in the receipt to show
   * WHICH earlier loop an earlier competency belongs to.
   */
  readonly sourceLoopId: string;
  /** Optional raw eval-suite reference (populated for "regression-suite" fixtures). */
  readonly evalSuiteId?: string;
  /** Optional source task-id for traceability. */
  readonly sourceTaskId?: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Replay-set assembly
// ---------------------------------------------------------------------------

export interface OmegaHoldoutRowReplayEntry {
  /** A held-out row from a prior promoted cohort. */
  readonly row: OmegaWeakTaskDatasetRow;
  /** The loop id the cohort belongs to. */
  readonly loopId: string;
  /** Fixture id — defaults to `"replay-{loopId}-{rowId}"` if not supplied. */
  readonly fixtureId?: string;
}

export interface OmegaRegressionSuiteReplayEntry {
  /** A captured regression suite (shape from regression.ts `createRegressionSuiteFromEvalResult`). */
  readonly suite: EvalSuite;
  /** The loop id the regression belongs to. */
  readonly loopId: string;
  /** Fixture id — defaults to `"replay-{loopId}-{suiteId}"` if not supplied. */
  readonly fixtureId?: string;
}

export interface AssembleReplaySetInput {
  /**
   * Held-out rows from each prior PROMOTED cohort.  The first loop's holdout rows are the
   * earliest-promoted competencies the next loop must not forget.
   */
  readonly holdoutRows?: readonly OmegaHoldoutRowReplayEntry[];
  /**
   * Regression suites captured from prior loop evidence (rejected/abort cases converted via
   * `createRegressionSuiteFromEvalResult` — reused from regression.ts, not forked).
   */
  readonly regressionSuites?: readonly OmegaRegressionSuiteReplayEntry[];
}

/**
 * Assemble a flat list of {@link OmegaReplayFixture}s from prior promoted cohorts' held-out
 * rows and captured regression fixtures.  This is a pure deterministic helper — no model,
 * no I/O.  The caller accumulates the entries across loop promotions and passes the assembled
 * set to {@link runOmegaSelfLearningReplayGate}.
 */
export function assembleReplaySet(input: AssembleReplaySetInput): OmegaReplayFixture[] {
  const fixtures: OmegaReplayFixture[] = [];

  for (const entry of input.holdoutRows ?? []) {
    const row = entry.row;
    const fixtureId =
      entry.fixtureId ?? `replay-${slugify(entry.loopId)}-${slugify(row.rowId)}`;
    fixtures.push({
      fixtureId,
      capability: row.capability,
      label: textStart(row.taskInput, 200),
      kind: "holdout-row",
      sourceLoopId: entry.loopId,
      sourceTaskId: row.rowId,
      ...(row.metadata !== undefined ? { metadata: row.metadata } : {})
    });
  }

  for (const entry of input.regressionSuites ?? []) {
    const suite = entry.suite;
    const fixtureId =
      entry.fixtureId ?? `replay-${slugify(entry.loopId)}-${slugify(suite.id)}`;
    const capability =
      (suite.metadata?.capability as string | undefined) ??
      (suite.metadata?.source as string | undefined) ??
      "regression";
    const label =
      suite.name ??
      (suite.description === undefined ? undefined : textStart(suite.description, 200)) ??
      suite.id;
    fixtures.push({
      fixtureId,
      capability,
      label,
      kind: "regression-suite",
      sourceLoopId: entry.loopId,
      evalSuiteId: suite.id,
      ...(suite.metadata !== undefined ? { metadata: suite.metadata } : {})
    });
  }

  return fixtures;
}

// ---------------------------------------------------------------------------
// Gate input / output types
// ---------------------------------------------------------------------------

export interface OmegaReplayCompetencyResult {
  /**
   * The earlier competency cluster (capability label).
   */
  readonly capability: string;
  /**
   * All fixtures that belong to this capability in the replay set.
   */
  readonly fixtures: readonly OmegaReplayFixtureResult[];
  readonly passed: boolean;
  readonly passedCount: number;
  readonly failedCount: number;
}

export interface OmegaReplayFixtureResult {
  readonly fixtureId: string;
  readonly label: string;
  readonly kind: "holdout-row" | "regression-suite";
  readonly sourceLoopId: string;
  readonly passed: boolean;
  readonly score?: number;
}

export type OmegaReplayGateDecision = "promote" | "reject";

export interface OmegaSelfLearningReplayGate {
  readonly protocol: typeof OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL;
  readonly gateId: string;
  readonly fingerprint: string;
  readonly at: string;
  /**
   * The overall verdict.  "promote" iff no earlier competency regressed beyond threshold.
   * When `replayFixtureCount === 0` the verdict is always "promote" (no evidence to gate on)
   * and `immediateGateOnly` is true — the caller should record this as "immediate-gate-only".
   */
  readonly decision: OmegaReplayGateDecision;
  /** True when the replay set was empty/missing — no earlier competencies to check. */
  readonly immediateGateOnly: boolean;
  readonly replayFixtureCount: number;
  readonly competencyResults: readonly OmegaReplayCompetencyResult[];
  /** Capabilities whose replay regressed. */
  readonly regressedCapabilities: readonly string[];
  /** Capabilities that passed replay (including capabilities with zero fixtures). */
  readonly passedCapabilities: readonly string[];
  /**
   * Max fraction of fixtures per capability allowed to fail before that capability is
   * considered regressed.  0 = strict (any failure ⇒ regressed).
   */
  readonly maxRegressionFraction: number;
  readonly reasons: readonly string[];
  readonly candidateLabel?: string;
  readonly metadata?: JsonObject;
}

export interface RunOmegaSelfLearningReplayGateInput {
  /**
   * The rolling earlier-competency replay set.  Assembled via `assembleReplaySet`.
   * An empty/missing set ⇒ no escalation (records "immediate-gate-only").
   */
  readonly replaySet?: readonly OmegaReplayFixture[];
  /**
   * Injected deterministic evaluator — must be pure (same fixture always returns same result
   * under the candidate being evaluated).  Required to make the gate unit-testable without a
   * model.
   */
  readonly evaluate: OmegaReplayEvaluator;
  /**
   * Max fraction of fixtures in a competency cluster that may fail before that cluster is
   * counted as regressed.  Default 0 (strict: any failure ⇒ regress).  Must be in [0, 1).
   */
  readonly maxRegressionFraction?: number;
  readonly candidateLabel?: string;
  readonly gateId?: string;
  readonly at?: string;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Gate implementation — pure + deterministic
// ---------------------------------------------------------------------------

/**
 * Run the delayed-replay anti-forgetting gate.
 *
 * Algorithm:
 *   1. If `replaySet` is empty/missing → immediate-gate-only, decision = "promote".
 *   2. Score every fixture in the replay set using the injected `evaluate` function.
 *   3. Group by capability.  A capability is "passed" iff its failure fraction
 *      ≤ `maxRegressionFraction`.
 *   4. Promote iff ALL capabilities passed.
 *
 * Pure + deterministic: a function of `replaySet` + `evaluate` results + thresholds.
 * No model call, no I/O, no randomness.
 */
export function runOmegaSelfLearningReplayGate(
  input: RunOmegaSelfLearningReplayGateInput
): OmegaSelfLearningReplayGate {
  const maxRegressionFraction = Math.max(
    0,
    Math.min(1, input.maxRegressionFraction ?? 0)
  );
  const at = input.at ?? nowIso();
  const replayFixtures = input.replaySet ?? [];

  // Fast path: no replay fixtures → no escalation (immediate-gate-only).
  if (replayFixtures.length === 0) {
    const gateId =
      input.gateId ??
      `replay-gate-${stableFingerprint({ immediateGateOnly: true, at }).slice(0, 16)}`;
    const fingerprint = stableFingerprint({
      protocol: OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL,
      decision: "promote",
      immediateGateOnly: true,
      replayFixtureCount: 0
    });
    const reasons = ["no earlier-competency fixtures in replay set — immediate-gate-only"];
    return cleanObject<OmegaSelfLearningReplayGate>({
      protocol: OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL,
      gateId,
      fingerprint,
      at,
      decision: "promote",
      immediateGateOnly: true,
      replayFixtureCount: 0,
      competencyResults: [],
      regressedCapabilities: [],
      passedCapabilities: [],
      maxRegressionFraction,
      reasons,
      ...(input.candidateLabel !== undefined ? { candidateLabel: input.candidateLabel } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
    });
  }

  // Score every fixture via the injected evaluator.
  const fixtureResults = new Map<string, OmegaReplayFixtureResult>();
  for (const fixture of replayFixtures) {
    const evalResult = input.evaluate(fixture);
    fixtureResults.set(fixture.fixtureId, {
      fixtureId: fixture.fixtureId,
      label: fixture.label,
      kind: fixture.kind,
      sourceLoopId: fixture.sourceLoopId,
      passed: evalResult.passed,
      ...(evalResult.score !== undefined ? { score: evalResult.score } : {})
    });
  }

  // Group by capability.
  const byCapability = new Map<string, OmegaReplayFixture[]>();
  for (const fixture of replayFixtures) {
    const list = byCapability.get(fixture.capability) ?? [];
    list.push(fixture);
    byCapability.set(fixture.capability, list);
  }

  const competencyResults: OmegaReplayCompetencyResult[] = [];
  const regressedCapabilities: string[] = [];
  const passedCapabilities: string[] = [];

  for (const [capability, fixtures] of [...byCapability.entries()].sort(
    ([a], [b]) => a.localeCompare(b)
  )) {
    const fixtureResultList = fixtures.map(
      (f) => fixtureResults.get(f.fixtureId)!
    );
    const passedCount = fixtureResultList.filter((r) => r.passed).length;
    const failedCount = fixtureResultList.length - passedCount;
    const failFraction =
      fixtureResultList.length > 0 ? failedCount / fixtureResultList.length : 0;
    const competencyPassed = failFraction <= maxRegressionFraction;

    competencyResults.push({
      capability,
      fixtures: fixtureResultList,
      passed: competencyPassed,
      passedCount,
      failedCount
    });

    if (competencyPassed) {
      passedCapabilities.push(capability);
    } else {
      regressedCapabilities.push(capability);
    }
  }

  const decision: OmegaReplayGateDecision =
    regressedCapabilities.length === 0 ? "promote" : "reject";

  const reasons: string[] = [
    `${replayFixtures.length} replay fixture(s) across ${byCapability.size} earlier competency cluster(s)`
  ];
  if (decision === "promote") {
    reasons.push(
      `all ${passedCapabilities.length} earlier competency cluster(s) passed — no regression detected`
    );
  } else {
    reasons.push(
      `${regressedCapabilities.length} earlier competency cluster(s) regressed: ${regressedCapabilities.join(", ")}`
    );
    if (maxRegressionFraction > 0) {
      reasons.push(
        `allowed regression fraction per cluster: ${maxRegressionFraction} (${Math.round(maxRegressionFraction * 100)}%)`
      );
    } else {
      reasons.push("strict mode (maxRegressionFraction=0): any fixture failure rejects");
    }
  }

  const fingerprintInput: JsonValue = {
    protocol: OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL,
    decision,
    regressedCapabilities: regressedCapabilities.sort(),
    passedCapabilities: passedCapabilities.sort(),
    replayFixtureCount: replayFixtures.length
  };
  const fingerprint = stableFingerprint(fingerprintInput);
  const gateId =
    input.gateId ??
    `replay-gate-${fingerprint.slice(0, 16)}`;

  return cleanObject<OmegaSelfLearningReplayGate>({
    protocol: OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL,
    gateId,
    fingerprint,
    at,
    decision,
    immediateGateOnly: false,
    replayFixtureCount: replayFixtures.length,
    competencyResults,
    regressedCapabilities,
    passedCapabilities,
    maxRegressionFraction,
    reasons,
    ...(input.candidateLabel !== undefined ? { candidateLabel: input.candidateLabel } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  });
}

// ---------------------------------------------------------------------------
// Serialisation helpers
// ---------------------------------------------------------------------------

export function omegaSelfLearningReplayGateToJson(
  gate: OmegaSelfLearningReplayGate
): JsonObject {
  return cleanObject(gate);
}

export function summarizeOmegaSelfLearningReplayGate(
  gate: OmegaSelfLearningReplayGate
): JsonObject {
  return cleanObject({
    protocol: gate.protocol,
    gateId: gate.gateId,
    decision: gate.decision,
    immediateGateOnly: gate.immediateGateOnly,
    replayFixtureCount: gate.replayFixtureCount,
    regressedCapabilities: gate.regressedCapabilities.length,
    passedCapabilities: gate.passedCapabilities.length
  });
}

export function isOmegaSelfLearningReplayGate(
  value: unknown
): value is OmegaSelfLearningReplayGate {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_SELF_LEARNING_REPLAY_GATE_PROTOCOL &&
    typeof value.fingerprint === "string" &&
    (value.decision === "promote" || value.decision === "reject")
  );
}

// ---------------------------------------------------------------------------
// Private utilities (mirrored from adaptation-promotion-gate.ts style)
// ---------------------------------------------------------------------------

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
  return createHash("sha256")
    .update(stableStringify(value))
    .digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableStringify(
            (value as Record<string, JsonValue>)[key] ?? null
          )}`
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value)
  );
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
import { textStart } from "./society-text-cut.js";
