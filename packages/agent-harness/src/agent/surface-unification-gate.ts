// Surface unification gate — one concern: rule on whether a set of surfaces still share ONE agent
// layer, and fail loudly on any divergence nobody declared.
//
// WHY THIS AND NOT `assessBenchmarkSurfaceTransfer` (surface-parity-gate.ts): that function answers
// "may a number measured here be called predictive there", which requires FULL interchangeability and
// is therefore almost always `not-transferable`. A gate that always fails teaches operators to
// switch it off. This one answers the question a regression gate can stay on for:
//
//     Did anything about the shared agent layer change that nobody decided?
//
// It splits the strict comparator's output (`execution-parity.ts`, the AUTHORITY) into three classes:
//
//   1. LOOP — `runtime_mismatch`, non-canonical, non-live. Always fatal, never declarable. Two
//      surfaces running different `OmegaRuntime` revisions are not one harness, and no rationale can
//      make them one. This is the single claim the one-harness thesis actually rests on.
//   2. DECLARED — a composition path or surface fact BOTH surfaces named in advance with a reason.
//      Reported in full, never erased, never fatal. AUDIT §6: the TUI's `rm` denylist compensates
//      for a non-ephemeral operator machine and managed's fail-closed browser origins are a product
//      default a benchmark must not be able to configure away. Forcing either equal is a security
//      regression, so the gate reports them instead of harmonising them.
//   3. UNDECLARED — everything else. This is drift, and it is what the gate exists to catch.
//
// The controller FINGERPRINT is deliberately class 2/3 rather than class 1: it hashes the organ
// profile and the resolved-runtime manifest, so two surfaces running one loop with different organ
// profiles legitimately differ there. The controller PROTOCOL and VERSION are class 1 — a different
// controller protocol is a different agent envelope.

import {
  compareOmegaExecutionCompositionAttestations,
  type OmegaExecutionCompositionParityGateResult,
  type OmegaExecutionCompositionParityViolation
} from "./execution-parity.js";
import {
  compareSurfaceParityAttestations,
  type SurfaceParityComparison,
  type SurfaceParityDivergence
} from "./surface-parity-gate.js";
import type { AssembledSurface } from "./assemble-surface.js";
import type { SurfaceDeclaredDivergence } from "./surface-parity-attestation.js";

export const OMEGA_SURFACE_UNIFICATION_GATE_PROTOCOL =
  "omega-surface-unification-gate/v1" as const;

/** Strict-comparator violation codes that no declaration may excuse. */
const LOOP_VIOLATION_CODES: ReadonlySet<string> = new Set([
  "runtime_mismatch",
  "left_non_canonical",
  "right_non_canonical",
  "left_not_live",
  "right_not_live"
]);

export interface SurfaceUnificationPairViolation {
  readonly code: string;
  readonly path: string;
  readonly left: string;
  readonly right: string;
  /** The declaration that excused it, when one did. */
  readonly declaredBy?: { readonly left: string; readonly right: string };
}

export interface SurfaceUnificationPairReport {
  readonly leftSurfaceId: string;
  readonly rightSurfaceId: string;
  /** The one claim the thesis rests on: same engine, same revision, same controller protocol. */
  readonly sharedLoop: boolean;
  readonly loopIdentity: string;
  /** Fatal: a different loop, a bypassed controller, or a cloned attestation. */
  readonly loopViolations: readonly SurfaceUnificationPairViolation[];
  /** Reported in full and never fatal: differences both surfaces declared as decisions. */
  readonly declaredDifferences: readonly SurfaceUnificationPairViolation[];
  /** Fatal: drift. A composition or surface-fact difference nobody declared. */
  readonly undeclaredDifferences: readonly SurfaceUnificationPairViolation[];
  /** Fatal: a compared fact neither surface could establish. An unknown is a refusal, not a tie. */
  readonly unestablishedFacts: readonly SurfaceParityDivergence[];
  /** The strict comparison, carried verbatim so a reader can audit the authority. */
  readonly executionParity: OmegaExecutionCompositionParityGateResult;
  readonly surfaceComparison: SurfaceParityComparison;
  readonly passed: boolean;
}

export interface SurfaceUnificationReport {
  readonly protocol: typeof OMEGA_SURFACE_UNIFICATION_GATE_PROTOCOL;
  readonly trustClass: "process-local-diagnostic";
  readonly surfaceIds: readonly string[];
  readonly pairs: readonly SurfaceUnificationPairReport[];
  readonly passed: boolean;
  /** One plain sentence per failing pair, naming the axis. Empty exactly when `passed`. */
  readonly failures: readonly string[];
}

export class OmegaSurfaceUnificationError extends Error {
  readonly report: SurfaceUnificationReport;

  constructor(report: SurfaceUnificationReport) {
    super(`surface unification gate failed:\n  ${report.failures.join("\n  ")}`);
    this.name = "OmegaSurfaceUnificationError";
    this.report = report;
  }
}

export interface SurfaceUnificationGateInput {
  /** At least two assembled surfaces, compared pairwise in the order given. */
  readonly surfaces: readonly AssembledSurface[];
}

/**
 * Evaluate unification WITHOUT throwing, so a campaign can archive a failing report next to the run
 * it qualifies. {@link assertSurfaceUnification} is the throwing form a test or a CI step uses.
 */
export function evaluateSurfaceUnification(
  input: SurfaceUnificationGateInput
): SurfaceUnificationReport {
  const surfaces = input.surfaces;
  if (!Array.isArray(surfaces) || surfaces.length < 2) {
    throw new TypeError("surface unification gate needs at least two assembled surfaces");
  }
  const pairs: SurfaceUnificationPairReport[] = [];
  for (let i = 0; i < surfaces.length; i += 1) {
    for (let j = i + 1; j < surfaces.length; j += 1) {
      pairs.push(comparePair(surfaces[i] as AssembledSurface, surfaces[j] as AssembledSurface));
    }
  }
  const failures = pairs.flatMap(describePairFailures);
  return Object.freeze({
    protocol: OMEGA_SURFACE_UNIFICATION_GATE_PROTOCOL,
    trustClass: "process-local-diagnostic" as const,
    surfaceIds: Object.freeze(surfaces.map((surface) => surface.surface.id)),
    pairs: Object.freeze(pairs),
    passed: failures.length === 0,
    failures: Object.freeze(failures)
  });
}

/** Throw with the complete report attached unless every pair shares one loop and nothing drifted. */
export function assertSurfaceUnification(
  input: SurfaceUnificationGateInput
): SurfaceUnificationReport {
  const report = evaluateSurfaceUnification(input);
  if (!report.passed) throw new OmegaSurfaceUnificationError(report);
  return report;
}

function comparePair(
  left: AssembledSurface,
  right: AssembledSurface
): SurfaceUnificationPairReport {
  const leftComposition = left.executionComposition;
  const rightComposition = right.executionComposition;
  const surfaceComparison = compareSurfaceParityAttestations(left.attestation, right.attestation);
  const leftDeclared = declarationsOf(left);
  const rightDeclared = declarationsOf(right);

  // An unsealed composition is itself a loop-class failure: without it the strict comparator — the
  // authority — cannot run at all, and a gate that passed on its absence would be asserting parity
  // it never checked.
  if (leftComposition === undefined || rightComposition === undefined) {
    const missing = leftComposition === undefined ? left.surface.id : right.surface.id;
    const violation: SurfaceUnificationPairViolation = {
      code: "composition_unsealed",
      path: "executionComposition",
      left: leftComposition === undefined ? "unsealed" : "sealed",
      right: rightComposition === undefined ? "unsealed" : "sealed"
    };
    return Object.freeze({
      leftSurfaceId: left.surface.id,
      rightSurfaceId: right.surface.id,
      sharedLoop: false,
      loopIdentity: `unsealed:${missing}`,
      loopViolations: Object.freeze([violation]),
      declaredDifferences: Object.freeze([]),
      undeclaredDifferences: Object.freeze([]),
      unestablishedFacts: Object.freeze(unestablished(surfaceComparison)),
      executionParity: unsealedParityResult(left, right),
      surfaceComparison,
      passed: false
    });
  }

  // Both attestations are handed to the authority. Withholding them would leave the strict
  // comparison blind to what each sandbox refuses, which is the difference the `rm` probe measured
  // and no composition field carries.
  const executionParity = compareOmegaExecutionCompositionAttestations({
    left: leftComposition,
    right: rightComposition,
    allowedSurfaceDifference: {
      left: leftComposition.surface,
      right: rightComposition.surface
    },
    leftSurface: left.attestation,
    rightSurface: right.attestation
  });

  const loopViolations: SurfaceUnificationPairViolation[] = [];
  const declaredDifferences: SurfaceUnificationPairViolation[] = [];
  const undeclaredDifferences: SurfaceUnificationPairViolation[] = [];

  for (const violation of executionParity.violations) {
    // The eleven surface facts are classified below from `surfaceComparison`, which separates a
    // DIFFERING fact from an UNESTABLISHED one — a distinction the strict comparator deliberately
    // does not draw, since for it an `unknown` is simply a refusal. Taking them from both places
    // would report the same sandbox restriction twice under two path spellings. Nothing is skipped:
    // `executionParity` keeps every one of them in its own `violations`, and this gate is strictly
    // stronger, because it also fails on an unknown that merely matches.
    if (violation.code === "surface_fact_mismatch") continue;
    if (LOOP_VIOLATION_CODES.has(violation.code)) {
      loopViolations.push(plain(violation));
      continue;
    }
    if (violation.code === "controller_mismatch" && controllerProtocolDiffers(violation)) {
      // Protocol/version is loop class; a bare fingerprint difference is an organ-profile
      // difference and falls through to the declarable classes below.
      loopViolations.push(plain(violation));
      continue;
    }
    classifyInto(violation, leftDeclared, rightDeclared, declaredDifferences, undeclaredDifferences);
  }

  // A surface fact that diverges but whose composition path was never emitted (the two new facts
  // `sandboxRestrictions` and `organPosture` are in NO composition field) must still be caught.
  for (const divergence of surfaceComparison.undeclaredDivergences) {
    if (divergence.reason !== "value_differs") continue;
    if (undeclaredDifferences.some((entry) => entry.path === divergence.fact)) continue;
    undeclaredDifferences.push({
      code: "surface_fact_mismatch",
      path: divergence.fact,
      left: divergence.left,
      right: divergence.right
    });
  }
  for (const divergence of surfaceComparison.divergences) {
    if (!divergence.declared || divergence.reason !== "value_differs") continue;
    if (declaredDifferences.some((entry) => entry.path === divergence.fact)) continue;
    declaredDifferences.push({
      code: "surface_fact_mismatch",
      path: divergence.fact,
      left: divergence.left,
      right: divergence.right,
      ...(divergence.declaredRationale !== undefined
        ? { declaredBy: divergence.declaredRationale }
        : {})
    });
  }

  const unestablishedFacts = unestablished(surfaceComparison);
  // A non-canonical attestation carries no `composition` at all — and is already a loop-class
  // violation above, so the label states the bypass rather than inventing a revision for it.
  const loopIdentity = leftComposition.canonicality === "canonical"
    ? `${leftComposition.composition.runtime.engine}:` +
      `${leftComposition.composition.runtime.version}:` +
      `${leftComposition.composition.runtime.implementationRevision.slice(0, 16)}`
    : `non-canonical:${leftComposition.bypass.kind}`;

  return Object.freeze({
    leftSurfaceId: left.surface.id,
    rightSurfaceId: right.surface.id,
    sharedLoop: loopViolations.length === 0,
    loopIdentity,
    loopViolations: Object.freeze(loopViolations),
    declaredDifferences: Object.freeze(declaredDifferences),
    undeclaredDifferences: Object.freeze(undeclaredDifferences),
    unestablishedFacts: Object.freeze(unestablishedFacts),
    executionParity,
    surfaceComparison,
    passed:
      loopViolations.length === 0 &&
      undeclaredDifferences.length === 0 &&
      unestablishedFacts.length === 0
  });
}

/**
 * Match a composition path against the declarations both sides made.
 *
 * A declaration on `composition.model` covers `composition.model.routeConfigHash`, because a surface
 * declaring "we bind a different provider" should not have to enumerate every hash that follows from
 * it. It does NOT cover `composition.memory.mode`: prefix matching is on path SEGMENTS, so a
 * declaration can never widen into a sibling it did not name.
 */
function classifyInto(
  violation: OmegaExecutionCompositionParityViolation,
  leftDeclared: readonly SurfaceDeclaredDivergence[],
  rightDeclared: readonly SurfaceDeclaredDivergence[],
  declaredDifferences: SurfaceUnificationPairViolation[],
  undeclaredDifferences: SurfaceUnificationPairViolation[]
): void {
  const leftMatch = matchDeclaration(leftDeclared, violation.path);
  const rightMatch = matchDeclaration(rightDeclared, violation.path);
  if (leftMatch !== undefined && rightMatch !== undefined) {
    declaredDifferences.push({
      ...plain(violation),
      declaredBy: { left: leftMatch, right: rightMatch }
    });
    return;
  }
  undeclaredDifferences.push(plain(violation));
}

function matchDeclaration(
  declarations: readonly SurfaceDeclaredDivergence[],
  path: string
): string | undefined {
  const segments = path.split(".");
  for (const declaration of declarations) {
    if (declaration.axis === path) return declaration.rationale;
    const axisSegments = declaration.axis.split(".");
    if (axisSegments.length > segments.length) continue;
    if (axisSegments.every((segment, index) => segment === segments[index])) {
      return declaration.rationale;
    }
  }
  return undefined;
}

/**
 * `composition.controller` fires as one violation carrying `protocol:version:fingerprint` on each
 * side. Only a protocol or version difference is loop class.
 */
function controllerProtocolDiffers(
  violation: OmegaExecutionCompositionParityViolation
): boolean {
  const left = violation.left.split(":");
  const right = violation.right.split(":");
  return left[0] !== right[0] || left[1] !== right[1];
}

function unestablished(comparison: SurfaceParityComparison): SurfaceParityDivergence[] {
  return comparison.divergences.filter((divergence) => divergence.reason !== "value_differs");
}

function declarationsOf(surface: AssembledSurface): readonly SurfaceDeclaredDivergence[] {
  return surface.attestation.declaredDivergences ?? [];
}

function plain(
  violation: OmegaExecutionCompositionParityViolation
): SurfaceUnificationPairViolation {
  return {
    code: violation.code,
    path: violation.path,
    left: violation.left,
    right: violation.right
  };
}

function unsealedParityResult(
  left: AssembledSurface,
  right: AssembledSurface
): OmegaExecutionCompositionParityGateResult {
  return Object.freeze({
    protocol: "omega-execution-composition-parity-diagnostic/v1" as const,
    status: "failed" as const,
    parity: false,
    trustClass: "process-local-diagnostic" as const,
    leftExecutionId: left.binding.executionId,
    rightExecutionId: right.binding.executionId,
    allowedDifference: { presentation: false, transport: false },
    // An unsealed composition means the strict comparison never ran, so it compared no surface facts
    // either. Reporting `true` here would let a caller believe a sandbox restriction check happened.
    surfaceFactsCompared: false,
    undeclaredViolations: Object.freeze([unsealedCompositionViolation(left, right)]),
    violations: Object.freeze([unsealedCompositionViolation(left, right)])
  });
}

function unsealedCompositionViolation(
  left: AssembledSurface,
  right: AssembledSurface
): OmegaExecutionCompositionParityViolation {
  return {
    code: "left_not_live" as const,
    path: "executionComposition",
    left: left.executionComposition === undefined ? "unsealed" : "sealed",
    right: right.executionComposition === undefined ? "unsealed" : "sealed"
  };
}

function describePairFailures(pair: SurfaceUnificationPairReport): string[] {
  if (pair.passed) return [];
  const failures: string[] = [];
  for (const violation of pair.loopViolations) {
    failures.push(
      `${pair.leftSurfaceId} vs ${pair.rightSurfaceId}: THEY DO NOT SHARE ONE LOOP — ` +
        `${violation.code} @ ${violation.path} (${violation.left} | ${violation.right}).`
    );
  }
  for (const violation of pair.undeclaredDifferences) {
    failures.push(
      `${pair.leftSurfaceId} vs ${pair.rightSurfaceId}: undeclared divergence at ` +
        `${violation.path} (${violation.left} | ${violation.right}). Either make the surfaces ` +
        "agree, or declare it on the binding with a rationale so it is reported rather than silent."
    );
  }
  for (const divergence of pair.unestablishedFacts) {
    failures.push(
      `${pair.leftSurfaceId} vs ${pair.rightSurfaceId}: ${divergence.fact} is not established ` +
        `(${divergence.left} | ${divergence.right}); an unknown fact cannot support a parity claim.`
    );
  }
  return failures;
}
