import {
  SURFACE_PARITY_COMPARED_FACTS,
  assertOmegaExecutionCompositionAttestation,
  isLiveOmegaExecutionCompositionAttestation,
  renderSurfaceFact,
  type CanonicalOmegaExecutionCompositionAttestation,
  type OmegaExecutionCompositionAttestation,
  type OmegaExecutionCompositionSurface,
  type SurfaceParityAttestation,
  type SurfaceParityFactName
} from "@omega/core";

/**
 * Strict process-local drift diagnostic for two live pre-dispatch observations.
 *
 * It is deliberately not release or benchmark evidence: completion, grader,
 * campaign, and cross-process provenance require their own host authority.
 *
 * WHAT IT COMPARES, and the blind spot that was closed. The composition identity is authoritative for
 * the controller, the runtime revision, the prompt, the tool inventory, the model route, approval,
 * memory, society and the sandbox CLASS. It is not, and was never designed to be, exhaustive: several
 * outcome-affecting facts reach it either not at all or only as an opaque digest. The sharpest is
 * `composition.sandbox.kind`, which reads `runtime-sandbox-factory` on a sandbox that denies `rm` and
 * on one that permits it — MEASURED, the same file survives on the TUI and is deleted on managed —
 * so this comparator used to report those two sandboxes as equal.
 *
 * Passing both surfaces' `SurfaceParityAttestation` (`leftSurface`/`rightSurface`) adds those facts
 * to the comparison. It is purely additive: no existing check is skipped or softened, `unknown` is
 * treated as a refusal rather than a tie, and a declared divergence is CLASSIFIED but never waived.
 */
export const OMEGA_EXECUTION_COMPOSITION_PARITY_GATE_PROTOCOL =
  "omega-execution-composition-parity-diagnostic/v1" as const;

export type OmegaExecutionCompositionParityViolationCode =
  | "left_non_canonical"
  | "right_non_canonical"
  | "left_not_live"
  | "right_not_live"
  | "left_surface_mismatch"
  | "right_surface_mismatch"
  | "controller_mismatch"
  | "runtime_mismatch"
  | "composition_mismatch"
  /**
   * An outcome-affecting fact the COMPOSITION IDENTITY CANNOT EXPRESS differs between the two
   * surfaces, or is not established on one of them.
   *
   * WHY THIS CODE EXISTS — the blind spot it closes. `composition.sandbox.kind` reads
   * `runtime-sandbox-factory` on the TUI, whose policy denies `rm sudo shutdown reboot mkfs dd`, AND
   * on managed, which denies nothing. MEASURED, not inferred: the same victim file SURVIVES on the
   * TUI (`Sandbox command is denied by policy: rm`) and is DELETED on managed (`exitCode 0`). Every
   * comparison this comparator made before called those two sandboxes equal, so a benchmark number
   * measured on one surface could be declared predictive of a surface where the same task inverts.
   *
   * The same applies to the browser origin policy (`unrestricted` vs a fail-closed empty allowlist
   * reach the identity only folded into `tools.inventoryHash`), the verifier identity, the organ
   * posture, the turn cap and the society mode.
   */
  | "surface_fact_mismatch";

export interface OmegaExecutionCompositionParitySurfacePolicy {
  /** Exact expected left surface. Wildcards are deliberately unsupported. */
  readonly left: OmegaExecutionCompositionSurface;
  /** Exact expected right surface. Wildcards are deliberately unsupported. */
  readonly right: OmegaExecutionCompositionSurface;
}

export interface OmegaExecutionCompositionParityGateInput {
  readonly left: OmegaExecutionCompositionAttestation;
  readonly right: OmegaExecutionCompositionAttestation;
  /**
   * Presentation and transport may differ only when both exact endpoint declarations were
   * reviewed and supplied here. No composition field can be waived.
   */
  readonly allowedSurfaceDifference: OmegaExecutionCompositionParitySurfacePolicy;
  /**
   * The two surfaces' parity attestations, when they exist.
   *
   * Supplying them can only ever ADD violations — every existing check runs unchanged and nothing
   * here can waive one. They exist because the composition identity is not, and was never designed
   * to be, exhaustive: `sandbox.kind` is the same string on an `rm`-denying and an `rm`-permitting
   * sandbox, so an outcome-affecting difference was structurally invisible to the authority.
   *
   * OPTIONAL rather than required, because two archived composition attestations must stay
   * comparable. An omission is not silent: {@link OmegaExecutionCompositionParityGateResult
   * .surfaceFactsCompared} reports `false`, so a passing result can never be mistaken for one that
   * checked what a sandbox refuses.
   */
  readonly leftSurface?: SurfaceParityAttestation;
  readonly rightSurface?: SurfaceParityAttestation;
}

export interface OmegaExecutionCompositionParityViolation {
  readonly code: OmegaExecutionCompositionParityViolationCode;
  readonly path: string;
  readonly left: string;
  readonly right: string;
  /**
   * `true` only when BOTH surfaces declared this axis in advance as a product decision.
   *
   * A DECLARATION NEVER WAIVES. The violation stays in {@link
   * OmegaExecutionCompositionParityGateResult.violations}, `status` stays `failed` and `parity` stays
   * `false`. This flag exists so a reader can separate "somebody decided the TUI must deny `rm` on an
   * operator's own laptop" from "something changed and nobody noticed" — the difference between a
   * gate that can be left switched on and one that fires on every run and gets turned off.
   *
   * One-sided declaration is deliberately not enough: if only the surface that "wins" writes a
   * rationale, a divergence gets classified as intentional by whichever side chose to write one.
   */
  readonly declared?: boolean;
  readonly declaredRationale?: { readonly left: string; readonly right: string };
}

export interface OmegaExecutionCompositionParityGateResult {
  readonly protocol: typeof OMEGA_EXECUTION_COMPOSITION_PARITY_GATE_PROTOCOL;
  readonly status: "passed" | "failed";
  readonly parity: boolean;
  readonly trustClass: "process-local-diagnostic";
  readonly leftExecutionId: string;
  readonly rightExecutionId: string;
  readonly leftCompositionFingerprint?: string;
  readonly rightCompositionFingerprint?: string;
  readonly allowedDifference: {
    readonly presentation: boolean;
    readonly transport: boolean;
  };
  /**
   * Whether the eleven facts the composition identity cannot express were compared at all.
   *
   * `false` means BOTH surface attestations were not supplied, so this result says nothing about what
   * either sandbox refuses, which browser origins either allows, or which verifier actually ran. A
   * `passed` status with this `false` is a narrower claim than one with it `true`, and a caller that
   * treats the two as the same is making a claim that was never checked.
   */
  readonly surfaceFactsCompared: boolean;
  /**
   * The subset of {@link violations} that NOBODY declared — the drift.
   *
   * This is the number a regression gate should be wired to. `parity` answers "are these two
   * compositions identical" (across different surfaces, almost never, and forcing it would be a
   * security regression); this answers "did anything change that no one decided".
   */
  readonly undeclaredViolations: readonly OmegaExecutionCompositionParityViolation[];
  readonly violations: readonly OmegaExecutionCompositionParityViolation[];
}

export class OmegaExecutionCompositionParityError extends Error {
  readonly result: OmegaExecutionCompositionParityGateResult;

  constructor(result: OmegaExecutionCompositionParityGateResult) {
    super(
      `execution composition parity failed: ${
        result.violations.map((violation) => `${violation.code}:${violation.path}`).join(", ")
      }`
    );
    this.name = "OmegaExecutionCompositionParityError";
    this.result = result;
  }
}

/** Evaluate parity without throwing so a campaign gate can archive a failed comparison. */
export function compareOmegaExecutionCompositionAttestations(
  input: OmegaExecutionCompositionParityGateInput
): OmegaExecutionCompositionParityGateResult {
  const left = assertOmegaExecutionCompositionAttestation(input.left);
  const right = assertOmegaExecutionCompositionAttestation(input.right);
  const violations: OmegaExecutionCompositionParityViolation[] = [];

  if (!isLiveOmegaExecutionCompositionAttestation(left)) {
    violations.push({
      code: "left_not_live",
      path: "left.provenance",
      left: "archive-or-clone",
      right: "live-process-issued"
    });
  }
  if (!isLiveOmegaExecutionCompositionAttestation(right)) {
    violations.push({
      code: "right_not_live",
      path: "right.provenance",
      left: "live-process-issued",
      right: "archive-or-clone"
    });
  }

  if (left.canonicality !== "canonical") {
    violations.push({
      code: "left_non_canonical",
      path: "left.canonicality",
      left: `${left.canonicality}:${left.bypass.kind}`,
      right: "canonical"
    });
  }
  if (right.canonicality !== "canonical") {
    violations.push({
      code: "right_non_canonical",
      path: "right.canonicality",
      left: "canonical",
      right: `${right.canonicality}:${right.bypass.kind}`
    });
  }

  const leftSurfaceMatches = sameSurface(left.surface, input.allowedSurfaceDifference.left);
  const rightSurfaceMatches = sameSurface(right.surface, input.allowedSurfaceDifference.right);
  if (!leftSurfaceMatches) {
    violations.push({
      code: "left_surface_mismatch",
      path: "left.surface",
      left: surfaceLabel(left.surface),
      right: surfaceLabel(input.allowedSurfaceDifference.left)
    });
  }
  if (!rightSurfaceMatches) {
    violations.push({
      code: "right_surface_mismatch",
      path: "right.surface",
      left: surfaceLabel(right.surface),
      right: surfaceLabel(input.allowedSurfaceDifference.right)
    });
  }

  if (left.canonicality === "canonical" && right.canonicality === "canonical") {
    compareCanonicalComposition(left, right, violations);
  }

  // The facts the composition identity cannot carry. Run LAST and purely additively: nothing above
  // is skipped, softened or re-decided by what follows.
  const leftSurface = input.leftSurface;
  const rightSurface = input.rightSurface;
  const surfaceFactsCompared = leftSurface !== undefined && rightSurface !== undefined;
  if (surfaceFactsCompared) {
    compareSurfaceFacts(leftSurface, rightSurface, violations);
  }

  const status = violations.length === 0 ? "passed" as const : "failed" as const;
  return {
    protocol: OMEGA_EXECUTION_COMPOSITION_PARITY_GATE_PROTOCOL,
    status,
    parity: status === "passed",
    trustClass: "process-local-diagnostic",
    leftExecutionId: left.executionId,
    rightExecutionId: right.executionId,
    ...(left.canonicality === "canonical"
      ? { leftCompositionFingerprint: left.compositionFingerprint }
      : {}),
    ...(right.canonicality === "canonical"
      ? { rightCompositionFingerprint: right.compositionFingerprint }
      : {}),
    allowedDifference: {
      presentation:
        input.allowedSurfaceDifference.left.presentationMode !==
        input.allowedSurfaceDifference.right.presentationMode,
      transport:
        input.allowedSurfaceDifference.left.transportMode !==
        input.allowedSurfaceDifference.right.transportMode
    },
    surfaceFactsCompared,
    undeclaredViolations: violations.filter((violation) => violation.declared !== true),
    violations
  };
}

/**
 * Compare the eleven facts the composition identity cannot express.
 *
 * `unknown` is NOT a tie. An unestablished fact cannot support a prediction, so an `unknown` on
 * either side is a violation carrying that surface's own stated reason — never a pass.
 */
function compareSurfaceFacts(
  left: SurfaceParityAttestation,
  right: SurfaceParityAttestation,
  violations: OmegaExecutionCompositionParityViolation[]
): void {
  const leftDeclared = declarationsByAxis(left);
  const rightDeclared = declarationsByAxis(right);
  for (const fact of SURFACE_PARITY_COMPARED_FACTS) {
    const leftValue = left.facts[fact];
    const rightValue = right.facts[fact];
    if (leftValue.known && rightValue.known && sameFactValue(leftValue.value, rightValue.value)) {
      continue;
    }
    const leftRationale = leftDeclared.get(fact);
    const rightRationale = rightDeclared.get(fact);
    // BOTH sides, or it is not an agreement — see OmegaExecutionCompositionParityViolation.declared.
    const declared = leftRationale !== undefined && rightRationale !== undefined;
    violations.push({
      code: "surface_fact_mismatch",
      path: `surface.${fact}`,
      left: renderSurfaceFact(leftValue),
      right: renderSurfaceFact(rightValue),
      declared,
      ...(declared
        ? { declaredRationale: { left: leftRationale, right: rightRationale } }
        : {})
    });
  }
}

/**
 * The fact-name declarations a surface made. `composition.`-prefixed axes are matched separately,
 * against the strict comparator's own paths, so a declaration naming `composition.model` cannot
 * excuse a legible fact and vice versa.
 */
function declarationsByAxis(
  attestation: SurfaceParityAttestation
): ReadonlyMap<SurfaceParityFactName, string> {
  const declarations = new Map<SurfaceParityFactName, string>();
  for (const entry of attestation.declaredDivergences ?? []) {
    if ((SURFACE_PARITY_COMPARED_FACTS as readonly string[]).includes(entry.axis)) {
      declarations.set(entry.axis as SurfaceParityFactName, entry.rationale);
    }
  }
  return declarations;
}

function sameFactValue(left: unknown, right: unknown): boolean {
  return canonicalFactJson(left) === canonicalFactJson(right);
}

function canonicalFactJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalFactJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalFactJson(child)}`);
  return `{${entries.join(",")}}`;
}

/** Return a passing process-local diagnostic or throw with the complete comparison attached. */
export function assertOmegaExecutionCompositionParity(
  input: OmegaExecutionCompositionParityGateInput
): OmegaExecutionCompositionParityGateResult {
  const result = compareOmegaExecutionCompositionAttestations(input);
  if (!result.parity) {
    throw new OmegaExecutionCompositionParityError(result);
  }
  return result;
}

function compareCanonicalComposition(
  left: CanonicalOmegaExecutionCompositionAttestation,
  right: CanonicalOmegaExecutionCompositionAttestation,
  violations: OmegaExecutionCompositionParityViolation[]
): void {
  const leftController = left.composition.controller;
  const rightController = right.composition.controller;
  if (
    leftController.protocol !== rightController.protocol ||
    leftController.version !== rightController.version ||
    leftController.fingerprint !== rightController.fingerprint
  ) {
    violations.push({
      code: "controller_mismatch",
      path: "composition.controller",
      left: `${leftController.protocol}:${leftController.version}:${leftController.fingerprint}`,
      right: `${rightController.protocol}:${rightController.version}:${rightController.fingerprint}`
    });
  }

  const leftRuntime = left.composition.runtime;
  const rightRuntime = right.composition.runtime;
  if (
    leftRuntime.engine !== rightRuntime.engine ||
    leftRuntime.version !== rightRuntime.version ||
    leftRuntime.implementationRevision !== rightRuntime.implementationRevision
  ) {
    violations.push({
      code: "runtime_mismatch",
      path: "composition.runtime",
      left: `${leftRuntime.engine}:${leftRuntime.version}:${leftRuntime.implementationRevision}`,
      right: `${rightRuntime.engine}:${rightRuntime.version}:${rightRuntime.implementationRevision}`
    });
  }

  if (left.compositionFingerprint !== right.compositionFingerprint) {
    for (const path of collectCompositionDifferences(left.composition, right.composition)) {
      violations.push({
        code: "composition_mismatch",
        path: `composition.${path}`,
        left: valueAtPath(left.composition, path),
        right: valueAtPath(right.composition, path)
      });
    }
    if (!violations.some((violation) => violation.code === "composition_mismatch")) {
      violations.push({
        code: "composition_mismatch",
        path: "compositionFingerprint",
        left: left.compositionFingerprint,
        right: right.compositionFingerprint
      });
    }
  }
}

function collectCompositionDifferences(
  left: object,
  right: object,
  prefix = ""
): string[] {
  const paths: string[] = [];
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  for (const key of keys) {
    const path = prefix.length === 0 ? key : `${prefix}.${key}`;
    const leftValue = (left as Record<string, unknown>)[key];
    const rightValue = (right as Record<string, unknown>)[key];
    if (isPlainObject(leftValue) && isPlainObject(rightValue)) {
      paths.push(...collectCompositionDifferences(leftValue, rightValue, path));
    } else if (JSON.stringify(leftValue) !== JSON.stringify(rightValue)) {
      paths.push(path);
    }
  }
  return paths;
}

function valueAtPath(value: object, path: string): string {
  let cursor: unknown = value;
  for (const segment of path.split(".")) {
    cursor = isPlainObject(cursor) ? cursor[segment] : undefined;
  }
  return typeof cursor === "string" ? cursor : JSON.stringify(cursor);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameSurface(
  observed: OmegaExecutionCompositionSurface,
  expected: OmegaExecutionCompositionSurface
): boolean {
  return observed.surfaceName === expected.surfaceName &&
    observed.presentationMode === expected.presentationMode &&
    observed.transportMode === expected.transportMode;
}

function surfaceLabel(surface: OmegaExecutionCompositionSurface): string {
  return `${surface.surfaceName}:${surface.presentationMode}:${surface.transportMode}`;
}
