// Surface parity gate — one concern: compare two surface attestations, and rule on whether a
// benchmark number measured on one may be called predictive of the other.
//
// The rule (AUDIT-2026-07-25.md §4 invariant 2): `presentationMode` and `transportMode` are the
// ONLY permitted differences. Every one of the nine composition facts must be KNOWN on both sides
// and equal. `unknown` on either side is not a tie — it is a refusal, because an unestablished fact
// cannot support a prediction.

import {
  SURFACE_PARITY_COMPARED_FACTS,
  renderSurfaceFact,
  type SurfaceParityAttestation,
  type SurfaceParityDescriptor,
  type SurfaceParityFactName,
  type SurfaceParityValue
} from "./surface-parity-attestation.js";
import type {
  OmegaExecutionCompositionParityGateResult,
  OmegaExecutionCompositionParityViolation
} from "./execution-parity.js";

export const OMEGA_SURFACE_PARITY_GATE_PROTOCOL = "omega-surface-parity-gate/v1" as const;

/** The complete waiver list. Nothing else is waivable, by construction. */
export const SURFACE_PARITY_PERMITTED_DIFFERENCES = Object.freeze([
  "presentationMode",
  "transportMode"
] as const);

export type SurfaceParityPermittedDifference =
  (typeof SURFACE_PARITY_PERMITTED_DIFFERENCES)[number];

export type SurfaceParityDivergenceReason =
  | "value_differs"
  | "unknown_left"
  | "unknown_right"
  | "unknown_both";

export interface SurfaceParityDivergence {
  readonly fact: SurfaceParityFactName;
  readonly reason: SurfaceParityDivergenceReason;
  /** Rendered value on the left surface; `unknown(<why>)` when the surface could not supply it. */
  readonly left: string;
  readonly right: string;
  /**
   * `true` only when BOTH surfaces declared this axis in advance as a product decision.
   *
   * One-sided declaration is deliberately NOT enough: if only the surface that "wins" declares it,
   * a divergence gets waved through by whichever side chose to write a rationale. A declaration is
   * an agreement between two surfaces that they are different on purpose.
   *
   * A declared divergence is still a divergence. `parity` stays false, the entry stays in
   * {@link SurfaceParityComparison.divergences}, and the two surfaces remain non-interchangeable.
   * Declaring changes who must act, not what is true.
   */
  readonly declared: boolean;
  /** The rationale both sides gave, when they gave one. */
  readonly declaredRationale?: { readonly left: string; readonly right: string };
}

export interface SurfaceParityComparison {
  readonly protocol: typeof OMEGA_SURFACE_PARITY_GATE_PROTOCOL;
  readonly trustClass: "process-local-diagnostic";
  readonly left: SurfaceParityDescriptor;
  readonly right: SurfaceParityDescriptor;
  readonly parity: boolean;
  readonly divergences: readonly SurfaceParityDivergence[];
  /**
   * The subset of {@link divergences} that NOBODY declared — the drift.
   *
   * This is the number a gate should be wired to. `parity` answers "are these two surfaces
   * interchangeable" (almost never, and it should not be forced); this answers "did anything change
   * that no one decided", which is the question a regression gate can actually stay switched on for.
   */
  readonly undeclaredDivergences: readonly SurfaceParityDivergence[];
  /** Which of the two waivable surface fields actually differed and were waived. */
  readonly permittedDifferences: readonly SurfaceParityPermittedDifference[];
}

/**
 * Pure structural comparison. No I/O, no clock, no live-object registry: the same two inputs always
 * produce the same result, so a harness can archive it next to the number it qualifies.
 */
export function compareSurfaceParityAttestations(
  left: SurfaceParityAttestation,
  right: SurfaceParityAttestation
): SurfaceParityComparison {
  const leftDeclared = declarationsByAxis(left);
  const rightDeclared = declarationsByAxis(right);
  const divergences: SurfaceParityDivergence[] = [];
  for (const fact of SURFACE_PARITY_COMPARED_FACTS) {
    const divergence = compareFact(fact, left.facts[fact], right.facts[fact]);
    if (divergence === undefined) continue;
    const leftRationale = leftDeclared.get(fact);
    const rightRationale = rightDeclared.get(fact);
    // BOTH sides, or it is not an agreement. See SurfaceParityDivergence.declared.
    const declared = leftRationale !== undefined && rightRationale !== undefined;
    divergences.push(
      Object.freeze({
        ...divergence,
        declared,
        ...(declared
          ? { declaredRationale: { left: leftRationale, right: rightRationale } }
          : {})
      })
    );
  }
  const permittedDifferences = SURFACE_PARITY_PERMITTED_DIFFERENCES.filter(
    (field) => left.surface[field] !== right.surface[field]
  );
  return Object.freeze({
    protocol: OMEGA_SURFACE_PARITY_GATE_PROTOCOL,
    trustClass: "process-local-diagnostic" as const,
    left: left.surface,
    right: right.surface,
    parity: divergences.length === 0,
    divergences: Object.freeze(divergences),
    undeclaredDivergences: Object.freeze(divergences.filter((entry) => !entry.declared)),
    permittedDifferences: Object.freeze([...permittedDifferences])
  });
}

/**
 * The fact-name declarations a surface made. `composition.`-prefixed axes are for the STRICT
 * comparator's paths (see `surface-unification-gate.ts`) and are deliberately not consulted here:
 * a declaration must name the legible fact to excuse the legible fact.
 */
function declarationsByAxis(
  attestation: SurfaceParityAttestation
): ReadonlyMap<string, string> {
  const declarations = new Map<string, string>();
  for (const entry of attestation.declaredDivergences ?? []) {
    declarations.set(entry.axis, entry.rationale);
  }
  return declarations;
}

export interface BenchmarkSurfaceTransferInput {
  /** Identifier of the number under question, e.g. `gaia-2026-07`, `tb2`, `swe-pro`. */
  readonly benchmarkId: string;
  /** The composition the number was ACTUALLY measured on. */
  readonly measuredOn: SurfaceParityAttestation;
  /** The composition the number is being claimed to predict. */
  readonly target: SurfaceParityAttestation;
  /**
   * The STRICT identity comparison of the same two compositions, from
   * {@link compareOmegaExecutionCompositionAttestations}. It is the authority; the nine surface
   * facts are the human-readable explanation layered on top.
   *
   * It is REQUIRED because the nine facts are deliberately legible rather than exhaustive, and an
   * adversarial review produced four false `transferable` verdicts without it: a different model
   * provider, an `rm`-denying vs `rm`-permitting sandbox, a real tool swapped for a no-op stub with
   * an identical schema, and a JSON clone of a live attestation. The strict comparator catches all
   * four. Omitting it can only ever be a claim of parity that was never checked.
   */
  readonly executionParity: OmegaExecutionCompositionParityGateResult;
}

export interface BenchmarkSurfaceTransferVerdict {
  readonly protocol: typeof OMEGA_SURFACE_PARITY_GATE_PROTOCOL;
  readonly trustClass: "process-local-diagnostic";
  readonly benchmarkId: string;
  readonly verdict: "transferable" | "not-transferable";
  readonly transferable: boolean;
  readonly measuredOnSurfaceId: string;
  readonly targetSurfaceId: string;
  /** Empty exactly when the verdict is `transferable`. */
  readonly divergences: readonly SurfaceParityDivergence[];
  /** One plain sentence per divergence, naming both values. Never empty. */
  readonly reasons: readonly string[];
  readonly comparison: SurfaceParityComparison;
  /** The strict comparison this verdict is gated on. Carried so a reader can audit the authority. */
  readonly executionParity: OmegaExecutionCompositionParityGateResult;
}

/**
 * Rule on a benchmark number's transferability from one surface to another.
 *
 * This never returns `transferable` on the strength of an absent fact: an `unknown` on either side
 * is reported as a divergence with the surface's own stated reason, and the verdict is
 * `not-transferable`.
 */
export function assessBenchmarkSurfaceTransfer(
  input: BenchmarkSurfaceTransferInput
): BenchmarkSurfaceTransferVerdict {
  const benchmarkId = requireText(input.benchmarkId, "benchmarkId");
  const comparison = compareSurfaceParityAttestations(input.measuredOn, input.target);
  const measuredOnSurfaceId = input.measuredOn.surface.id;
  const targetSurfaceId = input.target.surface.id;
  // The strict comparator is the authority. The eleven facts can agree while the compositions differ
  // in a way that changes outcomes — a swapped model, a stubbed tool with an identical schema, a
  // JSON clone of a live attestation — so parity requires BOTH, and a failure of either is reported.
  //
  // `executionParity.surfaceFactsCompared` is deliberately NOT required here: this function is handed
  // both surface attestations and runs `compareSurfaceParityAttestations` over all eleven facts
  // itself, so what a sandbox refuses is checked on this path whether or not the caller also gave
  // them to the strict comparator. The flag matters for a caller holding only a strict result.
  const strictPassed = input.executionParity.parity === true &&
    input.executionParity.status === "passed";
  const parity = comparison.parity && strictPassed;
  const strictReasons = strictPassed
    ? []
    : [
        `${benchmarkId} cannot be shown to transfer from "${measuredOnSurfaceId}" to ` +
          `"${targetSurfaceId}": the strict execution-composition comparison did not pass` +
          (input.executionParity.violations.length > 0
            ? ` (${input.executionParity.violations
                .map((violation: OmegaExecutionCompositionParityViolation) => `${violation.code}${violation.path ? ` @ ${violation.path}` : ""}`)
                .join(", ")})`
            : "") +
          ". The surface facts below are an explanation, not the authority."
      ];
  const reasons = parity
    ? [
        `${benchmarkId} measured on "${measuredOnSurfaceId}" transfers to "${targetSurfaceId}": all ` +
          `${SURFACE_PARITY_COMPARED_FACTS.length} composition facts are known and equal on both ` +
          `surfaces; only ${describePermitted(comparison.permittedDifferences)} differ.`
      ]
    : [
        ...strictReasons,
        ...comparison.divergences.map((divergence) =>
          explainDivergence(divergence, measuredOnSurfaceId, targetSurfaceId)
        )
      ];

  return Object.freeze({
    protocol: OMEGA_SURFACE_PARITY_GATE_PROTOCOL,
    trustClass: "process-local-diagnostic" as const,
    benchmarkId,
    verdict: parity ? ("transferable" as const) : ("not-transferable" as const),
    transferable: parity,
    executionParity: input.executionParity,
    measuredOnSurfaceId,
    targetSurfaceId,
    divergences: comparison.divergences,
    reasons: Object.freeze(reasons),
    comparison
  });
}

type UnclassifiedDivergence = Omit<SurfaceParityDivergence, "declared" | "declaredRationale">;

function compareFact(
  fact: SurfaceParityFactName,
  left: SurfaceParityValue<unknown>,
  right: SurfaceParityValue<unknown>
): UnclassifiedDivergence | undefined {
  const rendered = { left: renderSurfaceFact(left), right: renderSurfaceFact(right) };
  if (!left.known && !right.known) return { fact, reason: "unknown_both", ...rendered };
  if (!left.known) return { fact, reason: "unknown_left", ...rendered };
  if (!right.known) return { fact, reason: "unknown_right", ...rendered };
  if (canonicalJson(left.value) === canonicalJson(right.value)) return undefined;
  return { fact, reason: "value_differs", ...rendered };
}

function explainDivergence(
  divergence: SurfaceParityDivergence,
  measuredOnSurfaceId: string,
  targetSurfaceId: string
): string {
  switch (divergence.reason) {
    case "value_differs":
      return (
        `${divergence.fact} differs: "${measuredOnSurfaceId}" runs ${divergence.left}, ` +
        `"${targetSurfaceId}" runs ${divergence.right}.`
      );
    case "unknown_left":
      return (
        `${divergence.fact} is not established on the measured surface "${measuredOnSurfaceId}" ` +
        `(${divergence.left}), so it cannot be shown equal to "${targetSurfaceId}" ` +
        `(${divergence.right}).`
      );
    case "unknown_right":
      return (
        `${divergence.fact} is not established on the target surface "${targetSurfaceId}" ` +
        `(${divergence.right}), so "${measuredOnSurfaceId}" (${divergence.left}) cannot be shown ` +
        `to predict it.`
      );
    default:
      return (
        `${divergence.fact} is not established on either surface ` +
        `("${measuredOnSurfaceId}": ${divergence.left}; "${targetSurfaceId}": ${divergence.right}).`
      );
  }
}

function describePermitted(
  permitted: readonly SurfaceParityPermittedDifference[]
): string {
  return permitted.length === 0 ? "no surface fields" : permitted.join(" and ");
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, child]) => [key, sortJson(child)])
  );
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new TypeError(`surface parity gate ${field} must be a normalized non-empty string`);
  }
  return value;
}
