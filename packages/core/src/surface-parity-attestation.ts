// Surface parity attestation — one concern: state, per surface, the nine composition facts the
// one-harness audit found to be outcome-affecting, with an explicit `unknown` for anything a surface
// cannot supply today.
//
// WHY THIS EXISTS: a benchmark
// number measured on one surface is today treated as predictive of the others. It is not. This
// module makes the claim checkable; `surface-parity-gate.ts` makes a mismatch reported instead of
// silent.
//
// REUSE, NOT REPLACEMENT. `@omega/core`'s `ExecutionCompositionAttestation` already fingerprints
// prompt, tool inventory, approval, memory, sandbox and society, and it is the authority for those:
// `surfaceParityAttestationFromExecutionComposition` reads them straight off it and never
// recomputes them. It is extended here only where it genuinely cannot express what the audit named:
//
//   - browser origin policy  — not a field of the composition identity at all. It reaches the
//     composition only folded into `tools.inventoryHash`, where `Object.freeze([])` (deny-all) and
//     `undefined` (open web) are indistinguishable from any other tool-schema edit.
//   - verifier identity      — not a field. The isolation policy lives in the organ wiring, which
//     the composition identity does not carry.
//   - max turns              — bound into `controller.fingerprint` but not readable from it: a
//     24-turn bench arm and an unbounded product arm differ only as two opaque digests.
//   - society MODE           — the composition carries `delegateToolMounted: boolean`, which cannot
//     distinguish "off" from the TUI's out-of-controller orchestration.
//   - `unknown`              — the composition identity has no representation for "this surface
//     cannot supply this fact", and its constructor requires a live canonical controller, so a
//     surface that has not been converted can emit nothing at all rather than an honest partial.

//   - sandbox RESTRICTIONS  — the composition carries `sandbox.kind`, which is
//     `runtime-sandbox-factory` on every surface measured so far, while the TUI denies
//     `rm sudo shutdown reboot mkfs dd` and managed denies nothing. MEASURED: the same file survives
//     on one surface and is deleted on the other, and every existing attestation calls the two
//     sandboxes equal. It is compared here, with its own hash, rather than folded into
//     `sandbox.identityHash` — folding would invalidate every archived comparison to fix a fact that
//     was never in one.
//   - organ POSTURE        — not a field anywhere. `--json` took the TUI from 8 organs to 0 and its
//     verifier from `model-skeptic` to `none` with no record of the switch.

// WHY THIS PACKAGE — the contract sits LOW, the assembler stays HIGH.
//
// This module used to live in `@omega/agent-harness`, next to `assembleSurface`. That placement made
// one surface structurally unable to ever attest: `@omega/agent-harness` depends on `@omega/core` and
// never the reverse, and the MANAGED controller is built inside core
// (`harness-os/managed/agent-loop/executor.ts`). The one place managed assembles its controller was
// the one place that could not name the type it had to emit, so "one agent layer" stayed half true
// for the surface the product sells.
//
// The fix is not to move the ASSEMBLER down — `assembleSurface` needs `HarnessProfile`,
// `HarnessRuntimeComposition` and `buildOrgans`, which are genuinely harness concepts and would drag
// a profile catalogue into the kernel. It is to move the VOCABULARY down to where its own input
// already lives: every fact here is either read straight off `OmegaExecutionCompositionAttestation`
// (core's, three files away) or is a declaration ABOUT the same dispatch. A type that describes core's
// own attestation belongs beside it.
//
// What stayed in `@omega/agent-harness`: `surfaceParityFactsFromHarnessComposition`, the adapter that
// reads these facts off a `HarnessProfile`. It is the only member of this module that ever needed a
// harness type, and it is re-exported from the old path so no call site moved.

import type { OmegaExecutionCompositionAttestation } from "./execution-composition-attestation.js";
import { isSurfaceOrganPosture, type SurfaceOrganPosture } from "./surface-organ-posture.js";

export const OMEGA_SURFACE_PARITY_PROTOCOL = "omega-surface-parity-attestation/v1" as const;

/**
 * A fact is either KNOWN with a value, or UNKNOWN with the reason the surface cannot supply it.
 * There is deliberately no third state and no default: guessing a default here is exactly the
 * silent-assertion failure this module exists to stop.
 */
export type SurfaceParityValue<T> =
  | { readonly known: true; readonly value: T }
  | { readonly known: false; readonly reason: string };

export function knownSurfaceFact<T>(value: T): SurfaceParityValue<T> {
  return Object.freeze({ known: true as const, value });
}

export function unknownSurfaceFact<T>(reason: string): SurfaceParityValue<T> {
  return Object.freeze({ known: false as const, reason: requireText(reason, "unknown reason") });
}

/**
 * The effective navigation policy handed to the browser tool provider.
 *
 * `unrestricted` is `allowedOrigins: undefined` (browser-tools-provider/src/index.ts — no
 * policy object is built, so every URL passes). `allowlist` with zero origins is the managed
 * authored-agent default `Object.freeze([])`, under which every navigation is denied. They are
 * opposites and must never collapse to one label.
 *
 * `restricted` is a policy with a deny list or an IP-literal block, with or without an allow list.
 * It states how many origins each list holds and whether IP literals are refused, and names no
 * origin: `allowedOriginCount` is null when no allow list is set (any origin the deny rules leave).
 * A `restricted` value must hold at least one deny entry or block IP literals: with neither it
 * restricts nothing, and is refused. Record `unrestricted` or `allowlist` instead.
 */
export type SurfaceBrowserOriginPolicy =
  | { readonly kind: "no-browser" }
  | { readonly kind: "unrestricted" }
  | { readonly kind: "allowlist"; readonly origins: readonly string[] }
  | {
      readonly kind: "restricted";
      readonly allowedOriginCount: number | null;
      readonly deniedOriginCount: number;
      readonly ipLiteralsBlocked: boolean;
    };

export interface SurfaceVerifierIdentity {
  readonly mode: "none" | "model-skeptic" | "executed-spec";
  /** Fail-open/fail-closed posture when no disposable isolated verifier attempt can be staged. */
  readonly isolationUnavailable: "abstain" | "block" | "not-applicable";
  readonly implementationId: string;
}

/**
 * The identity of a declared executed-spec verifier whose sandbox cannot stage a disposable isolated
 * attempt, so `runtime.ts` installs the verdict stub instead of a real verifier.
 *
 * It lives in core because the substitution it names is core's: `runtime.ts` swaps the verifier for
 * `unavailableExecutedVerificationVerdict` whenever `beginExecutedVerificationAttempt` is absent. A
 * surface that reported the profile's `executed_spec` identity in that state would be describing a
 * verifier that never ran.
 */
export const OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE =
  "omega-executed-verifier/unavailable/v1" as const;

/**
 * A host-supplied verifier that carries no implementation identity at all.
 *
 * Reported as `unknown` rather than as a fact: an id meaning "unidentified" cannot separate a real
 * isolated verifier from an always-accepting stub, and treating it as established would launder the
 * largest transfer break through the gate that exists to catch it.
 */
export const OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED =
  "omega-executed-verifier/unidentified-host/v1" as const;

/**
 * `delegate-tool` = society reached through a mounted `delegate_to_society` tool inside the agent
 * envelope. `orchestrated` = the host decomposes and drives members itself, outside the tool layer.
 * Both are called "society" and they are not the same execution.
 */
export type SurfaceSocietyMode = "off" | "delegate-tool" | "orchestrated";

/**
 * What the sandbox actually refuses.
 *
 * MEASURED, not inferred (`probes/parity-today-probe-rm.mjs`): with the TUI's policy the victim file
 * SURVIVES (`Sandbox command is denied by policy: rm`); with managed's it is DELETED (`exitCode 0`).
 * Both surfaces report `sandboxClass: "runtime-sandbox-factory"`, so before this fact existed a
 * passing parity comparison did not mean two surfaces would behave the same on a destructive task.
 *
 * An EMPTY denylist is a declared fact, not an absent field: "this surface denies nothing" must be
 * sayable and must compare UNEQUAL to "this surface denies six commands".
 */
export interface SurfaceSandboxRestrictions {
  readonly commandDenylist: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly inheritEnv: boolean;
  readonly confineShell: "off" | "auto" | "required" | "not-applicable";
}

/** The eleven outcome-affecting facts, in comparison order. */
export const SURFACE_PARITY_COMPARED_FACTS = Object.freeze([
  "promptHash",
  "toolInventoryHash",
  "approvalMode",
  "browserOriginPolicy",
  "sandboxClass",
  "sandboxRestrictions",
  "organPosture",
  "verifier",
  "memoryMode",
  "societyMode",
  "maxTurns"
] as const);

export type SurfaceParityFactName = (typeof SURFACE_PARITY_COMPARED_FACTS)[number];

export interface SurfaceParityFacts {
  readonly promptHash: SurfaceParityValue<string>;
  readonly toolInventoryHash: SurfaceParityValue<string>;
  readonly approvalMode: SurfaceParityValue<string>;
  readonly browserOriginPolicy: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
  readonly sandboxClass: SurfaceParityValue<string>;
  /** What the sandbox refuses. `sandboxClass` compares equal across sandboxes that are opposites. */
  readonly sandboxRestrictions: SurfaceParityValue<SurfaceSandboxRestrictions>;
  /** Flagship component stack or none. `--json` silently flipped this and disarmed the verifier with it. */
  readonly organPosture: SurfaceParityValue<SurfaceOrganPosture>;
  readonly verifier: SurfaceParityValue<SurfaceVerifierIdentity>;
  readonly memoryMode: SurfaceParityValue<string>;
  readonly societyMode: SurfaceParityValue<SurfaceSocietyMode>;
  readonly maxTurns: SurfaceParityValue<number>;
}

/**
 * A difference a surface states IN ADVANCE is a legitimate product decision rather than drift.
 *
 * This is the mechanism that keeps the gate honest without making it force sameness. AUDIT §6 lists
 * differences that must be REPORTED and never normalised — the TUI's `rm` denylist compensates for a
 * non-ephemeral operator machine, managed's fail-closed `Object.freeze([])` browser origins are a
 * product default a benchmark must not be able to configure away, the four-way operator approval axis
 * is a different product from `review`/`auto`. Harmonising any of those in either direction is a
 * security regression.
 *
 * A declaration does NOT make two surfaces equal and never removes a divergence from the report. It
 * only distinguishes "we know, here is why" from "nobody noticed" — which is the whole difference
 * between a gate that can be left on and one that gets switched off.
 */
export interface SurfaceDeclaredDivergence {
  /**
   * A {@link SurfaceParityFactName}, or a `composition.` path prefix from the strict comparator
   * (e.g. `composition.model` covers `composition.model.routeConfigHash`).
   */
  readonly axis: string;
  /** Why this difference is a decision. An empty or vague rationale is refused, not defaulted. */
  readonly rationale: string;
}

export interface SurfaceParityDescriptor {
  /** Which surface this is: `tui`, `managed`, `chat`, `desktop`, `bench`, … */
  readonly id: string;
  readonly presentationMode: string;
  readonly transportMode: string;
}

export interface SurfaceParityAttestationSource {
  readonly kind: "execution-composition" | "declared";
  readonly executionId?: string;
  readonly canonicality?: "canonical" | "non-canonical";
}

/**
 * A process-local composition observation for ONE surface.
 *
 * This is a diagnostic archive, not authenticated cross-process evidence: it carries no signature
 * and no live-issuance proof, so it cannot promote a benchmark number to release evidence. It can
 * only refuse to call one predictive of another.
 */
export interface SurfaceParityAttestation {
  readonly protocol: typeof OMEGA_SURFACE_PARITY_PROTOCOL;
  readonly evidenceClass: "surface-composition";
  readonly surface: SurfaceParityDescriptor;
  readonly facts: SurfaceParityFacts;
  readonly source: SurfaceParityAttestationSource;
  /** Differences this surface states are decisions. Empty means "this surface claims none". */
  readonly declaredDivergences: readonly SurfaceDeclaredDivergence[];
}

export interface CreateSurfaceParityAttestationInput {
  readonly surface: SurfaceParityDescriptor;
  readonly facts: SurfaceParityFacts;
  readonly source?: SurfaceParityAttestationSource;
  readonly declaredDivergences?: readonly SurfaceDeclaredDivergence[];
}

export function createSurfaceParityAttestation(
  input: CreateSurfaceParityAttestationInput
): SurfaceParityAttestation {
  const surface: SurfaceParityDescriptor = {
    id: requireText(input.surface.id, "surface.id"),
    presentationMode: requireText(input.surface.presentationMode, "surface.presentationMode"),
    transportMode: requireText(input.surface.transportMode, "surface.transportMode")
  };
  const facts = {} as Record<SurfaceParityFactName, SurfaceParityValue<unknown>>;
  for (const name of SURFACE_PARITY_COMPARED_FACTS) {
    facts[name] = validateFact(name, input.facts[name]);
  }
  return deepFreeze({
    protocol: OMEGA_SURFACE_PARITY_PROTOCOL,
    evidenceClass: "surface-composition" as const,
    surface,
    facts: facts as unknown as SurfaceParityFacts,
    source: input.source ?? { kind: "declared" as const },
    declaredDivergences: normalizeDeclaredDivergences(input.declaredDivergences)
  });
}

/**
 * A declaration must name a real axis and say something. A rationale under 20 characters cannot
 * carry a reason, and an axis that is neither a compared fact nor a `composition.` path would make
 * the declaration unmatchable — an unfalsifiable escape hatch rather than a statement.
 */
export function normalizeDeclaredDivergences(
  declared: readonly SurfaceDeclaredDivergence[] | undefined
): readonly SurfaceDeclaredDivergence[] {
  if (declared === undefined) return Object.freeze([]);
  if (!Array.isArray(declared)) {
    throw new TypeError("surface parity declaredDivergences must be an array");
  }
  const seen = new Set<string>();
  const normalized = declared.map((entry) => {
    const axis = requireText(entry?.axis, "declaredDivergences[].axis");
    if (
      !(SURFACE_PARITY_COMPARED_FACTS as readonly string[]).includes(axis) &&
      !axis.startsWith("composition.")
    ) {
      throw new TypeError(
        `surface parity declaredDivergences axis "${axis}" must be a compared fact ` +
          `(${SURFACE_PARITY_COMPARED_FACTS.join(", ")}) or a "composition." path prefix`
      );
    }
    const rationale = requireText(entry.rationale, "declaredDivergences[].rationale");
    if (rationale.length < 20) {
      throw new TypeError(
        `surface parity declaredDivergences rationale for "${axis}" must state a reason, not a label`
      );
    }
    if (seen.has(axis)) {
      throw new TypeError(`surface parity declaredDivergences axis "${axis}" is declared twice`);
    }
    seen.add(axis);
    return Object.freeze({ axis, rationale });
  });
  return Object.freeze(normalized);
}

export interface SurfaceParityAttestationFromExecutionCompositionInput {
  /** The surface's own live pre-dispatch observation. Its fields are read, never recomputed. */
  readonly attestation: OmegaExecutionCompositionAttestation;
  /** Defaults to the attestation's own `surface.surfaceName`. */
  readonly surfaceId?: string;
  /**
   * REQUIRED, because the execution-composition attestation cannot express these. Pass
   * `unknownSurfaceFact(reason)` when the surface genuinely cannot supply one — never a guess.
   */
  readonly browserOriginPolicy: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
  readonly verifier: SurfaceParityValue<SurfaceVerifierIdentity>;
  readonly maxTurns: SurfaceParityValue<number>;
  /**
   * REQUIRED for the same reason as the three above: the composition identity reports
   * `sandbox.kind` only, which is `runtime-sandbox-factory` on an `rm`-denying and an `rm`-permitting
   * sandbox alike. There is no value that could be defaulted here that would not be a guess about
   * what a surface refuses.
   */
  readonly sandboxRestrictions: SurfaceParityValue<SurfaceSandboxRestrictions>;
  /** REQUIRED: whether the flagship component stack was built. No composition field carries it. */
  readonly organPosture: SurfaceParityValue<SurfaceOrganPosture>;
  /**
   * Optional ONLY because a mounted `delegate_to_society` proves `delegate-tool` on its own. With
   * the tool absent the attestation cannot tell "off" from out-of-controller orchestration, so an
   * unsupplied value becomes `unknown` rather than "off".
   */
  readonly societyMode?: SurfaceParityValue<SurfaceSocietyMode>;
  readonly declaredDivergences?: readonly SurfaceDeclaredDivergence[];
}

/**
 * Derive a surface attestation from a real `ExecutionCompositionAttestation`.
 *
 * Canonical dispatches yield five facts straight from the composition identity. A NON-canonical
 * dispatch (`command-plan`, `direct-runtime`) bypassed the canonical controller, so those five are
 * reported `unknown` naming the bypass — the surface-supplied binding facts are still recorded,
 * because they remain true of the binding even when the controller was skipped.
 */
export function surfaceParityAttestationFromExecutionComposition(
  input: SurfaceParityAttestationFromExecutionCompositionInput
): SurfaceParityAttestation {
  const observed = input.attestation;
  const surfaceId = input.surfaceId ?? observed.surface.surfaceName;
  const societyMode = resolveSocietyMode(observed, input.societyMode);

  const derived: Pick<
    SurfaceParityFacts,
    "promptHash" | "toolInventoryHash" | "approvalMode" | "sandboxClass" | "memoryMode"
  > = observed.canonicality === "canonical"
    ? {
        promptHash: knownSurfaceFact(observed.composition.prompt.hash),
        toolInventoryHash: knownSurfaceFact(observed.composition.tools.inventoryHash),
        approvalMode: knownSurfaceFact(observed.composition.approval.mode),
        sandboxClass: knownSurfaceFact(observed.composition.sandbox.kind),
        memoryMode: knownSurfaceFact(observed.composition.memory.mode)
      }
    : {
        promptHash: unknownSurfaceFact(bypassReason(observed, "prompt")),
        toolInventoryHash: unknownSurfaceFact(bypassReason(observed, "tool inventory")),
        approvalMode: unknownSurfaceFact(bypassReason(observed, "approval mode")),
        sandboxClass: unknownSurfaceFact(bypassReason(observed, "sandbox class")),
        memoryMode: unknownSurfaceFact(bypassReason(observed, "memory mode"))
      };

  return createSurfaceParityAttestation({
    surface: {
      id: surfaceId,
      presentationMode: observed.surface.presentationMode,
      transportMode: observed.surface.transportMode
    },
    facts: {
      ...derived,
      browserOriginPolicy: input.browserOriginPolicy,
      sandboxRestrictions: input.sandboxRestrictions,
      organPosture: input.organPosture,
      verifier: input.verifier,
      societyMode,
      maxTurns: input.maxTurns
    },
    source: {
      kind: "execution-composition",
      executionId: observed.executionId,
      canonicality: observed.canonicality
    },
    ...(input.declaredDivergences !== undefined
      ? { declaredDivergences: input.declaredDivergences }
      : {})
  });
}

/** Stable one-line rendering used by the gate's divergence list. */
export function renderSurfaceFact(value: SurfaceParityValue<unknown>): string {
  if (!value.known) return `unknown(${value.reason})`;
  return typeof value.value === "string" ? value.value : JSON.stringify(value.value);
}

function resolveSocietyMode(
  observed: OmegaExecutionCompositionAttestation,
  supplied: SurfaceParityValue<SurfaceSocietyMode> | undefined
): SurfaceParityValue<SurfaceSocietyMode> {
  const delegateToolMounted =
    observed.canonicality === "canonical" && observed.composition.society.delegateToolMounted;
  if (delegateToolMounted) {
    if (supplied !== undefined && supplied.known && supplied.value !== "delegate-tool") {
      throw new TypeError(
        `surface parity societyMode "${supplied.value}" contradicts a mounted delegate_to_society tool`
      );
    }
    return knownSurfaceFact("delegate-tool");
  }
  if (supplied !== undefined) return supplied;
  if (observed.canonicality !== "canonical") {
    return unknownSurfaceFact(bypassReason(observed, "society mode"));
  }
  return unknownSurfaceFact(
    "no delegate_to_society tool is mounted, which cannot distinguish society-off from " +
      "host orchestration outside the canonical controller; the surface supplied no society mode"
  );
}

function bypassReason(
  observed: OmegaExecutionCompositionAttestation,
  field: string
): string {
  const bypass = observed.canonicality === "non-canonical" ? observed.bypass : undefined;
  return (
    `${field} is not observable: this dispatch bypassed the canonical controller` +
    (bypass === undefined ? "" : ` (${bypass.kind}: ${bypass.reason})`)
  );
}

function validateFact(
  name: SurfaceParityFactName,
  value: SurfaceParityValue<unknown> | undefined
): SurfaceParityValue<unknown> {
  if (value === null || typeof value !== "object") {
    throw new TypeError(`surface parity fact "${name}" must be a known/unknown record`);
  }
  if (value.known === false) {
    return unknownSurfaceFact(requireText(value.reason, `fact "${name}" unknown reason`));
  }
  if (value.known !== true) {
    throw new TypeError(`surface parity fact "${name}" must set known to true or false`);
  }
  validateKnownFact(name, value.value);
  // Sorted once, here, so a difference in DECLARATION ORDER can never be reported as a difference in
  // what a sandbox refuses.
  return knownSurfaceFact(
    name === "sandboxRestrictions"
      ? canonicalSurfaceSandboxRestrictions(value.value as SurfaceSandboxRestrictions)
      : value.value
  );
}

function validateKnownFact(name: SurfaceParityFactName, value: unknown): void {
  if (name === "maxTurns") {
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
      throw new TypeError("surface parity fact \"maxTurns\" must be a non-negative safe integer");
    }
    return;
  }
  if (name === "browserOriginPolicy") {
    validateBrowserOriginPolicy(value);
    return;
  }
  if (name === "sandboxRestrictions") {
    validateSandboxRestrictions(value);
    return;
  }
  if (name === "organPosture") {
    if (!isSurfaceOrganPosture(value)) {
      throw new TypeError("surface parity fact \"organPosture\" must be flagship or lean");
    }
    return;
  }
  if (name === "verifier") {
    validateVerifierIdentity(value);
    return;
  }
  if (name === "societyMode") {
    if (value !== "off" && value !== "delegate-tool" && value !== "orchestrated") {
      throw new TypeError(
        "surface parity fact \"societyMode\" must be off, delegate-tool, or orchestrated"
      );
    }
    return;
  }
  requireText(value, `fact "${name}"`);
}

const RESTRICTED_POLICY_KEYS: ReadonlySet<string> = new Set(["kind", "allowedOriginCount", "deniedOriginCount", "ipLiteralsBlocked"]);

function validateBrowserOriginPolicy(value: unknown): void {
  if (value === null || typeof value !== "object") {
    throw new TypeError("surface parity browserOriginPolicy must be an object");
  }
  const policy = value as SurfaceBrowserOriginPolicy;
  if (policy.kind === "no-browser" || policy.kind === "unrestricted") return;
  if (policy.kind === "restricted") {
    // A restricted value counts origins and names none: any other key (an `origins` list, say) would carry names into the seal.
    const unknown = Object.keys(policy).filter((key) => !RESTRICTED_POLICY_KEYS.has(key));
    if (unknown.length > 0) {
      throw new TypeError("surface parity browserOriginPolicy restricted carries only kind, allowedOriginCount, deniedOriginCount and ipLiteralsBlocked");
    }
    const allowed = Object.hasOwn(policy, "allowedOriginCount") ? policy.allowedOriginCount : undefined;
    if (allowed !== null && !isCount(allowed)) {
      throw new TypeError(
        "surface parity browserOriginPolicy restricted.allowedOriginCount must be null or a non-negative safe integer"
      );
    }
    if (!isCount(Object.hasOwn(policy, "deniedOriginCount") ? policy.deniedOriginCount : undefined)) {
      throw new TypeError(
        "surface parity browserOriginPolicy restricted.deniedOriginCount must be a non-negative safe integer"
      );
    }
    if (typeof (Object.hasOwn(policy, "ipLiteralsBlocked") ? policy.ipLiteralsBlocked : undefined) !== "boolean") {
      throw new TypeError("surface parity browserOriginPolicy restricted.ipLiteralsBlocked must be boolean");
    }
    if (policy.deniedOriginCount === 0 && policy.ipLiteralsBlocked === false) {
      throw new TypeError(
        "surface parity browserOriginPolicy restricted needs a deny entry or the IP-literal block; with neither, record unrestricted or allowlist"
      );
    }
    return;
  }
  if (policy.kind !== "allowlist" || !Array.isArray(policy.origins)) {
    throw new TypeError(
      "surface parity browserOriginPolicy must be no-browser, unrestricted, restricted, or allowlist with origins"
    );
  }
  for (const origin of policy.origins) requireText(origin, "browserOriginPolicy origin");
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Order is NOT normalised away. Two surfaces that deny the same six commands in a different order
 * are the same sandbox, so the lists are compared sorted; but they are validated as stated so a
 * surface cannot declare a denylist containing an empty string and have it silently dropped.
 */
function validateSandboxRestrictions(value: unknown): void {
  if (value === null || typeof value !== "object") {
    throw new TypeError("surface parity sandboxRestrictions must be an object");
  }
  const restrictions = value as SurfaceSandboxRestrictions;
  if (!Array.isArray(restrictions.commandDenylist) || !Array.isArray(restrictions.forbiddenPaths)) {
    throw new TypeError(
      "surface parity sandboxRestrictions.commandDenylist and forbiddenPaths must be arrays"
    );
  }
  for (const command of restrictions.commandDenylist) {
    requireText(command, "sandboxRestrictions.commandDenylist[]");
  }
  for (const path of restrictions.forbiddenPaths) {
    requireText(path, "sandboxRestrictions.forbiddenPaths[]");
  }
  if (typeof restrictions.inheritEnv !== "boolean") {
    throw new TypeError("surface parity sandboxRestrictions.inheritEnv must be boolean");
  }
  if (
    restrictions.confineShell !== "off" &&
    restrictions.confineShell !== "auto" &&
    restrictions.confineShell !== "required" &&
    restrictions.confineShell !== "not-applicable"
  ) {
    throw new TypeError(
      "surface parity sandboxRestrictions.confineShell must be off, auto, required or not-applicable"
    );
  }
}

/**
 * The canonical rendering of a restriction set: sorted lists, so "denies rm and sudo" compares equal
 * to "denies sudo and rm" and unequal to "denies nothing".
 */
export function canonicalSurfaceSandboxRestrictions(
  restrictions: SurfaceSandboxRestrictions
): SurfaceSandboxRestrictions {
  return Object.freeze({
    commandDenylist: Object.freeze([...restrictions.commandDenylist].sort()),
    forbiddenPaths: Object.freeze([...restrictions.forbiddenPaths].sort()),
    inheritEnv: restrictions.inheritEnv,
    confineShell: restrictions.confineShell
  });
}

function validateVerifierIdentity(value: unknown): void {
  if (value === null || typeof value !== "object") {
    throw new TypeError("surface parity verifier must be an object");
  }
  const verifier = value as SurfaceVerifierIdentity;
  if (
    verifier.mode !== "none" &&
    verifier.mode !== "model-skeptic" &&
    verifier.mode !== "executed-spec"
  ) {
    throw new TypeError("surface parity verifier.mode must be none, model-skeptic, or executed-spec");
  }
  if (
    verifier.isolationUnavailable !== "abstain" &&
    verifier.isolationUnavailable !== "block" &&
    verifier.isolationUnavailable !== "not-applicable"
  ) {
    throw new TypeError(
      "surface parity verifier.isolationUnavailable must be abstain, block, or not-applicable"
    );
  }
  requireText(verifier.implementationId, "verifier.implementationId");
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new TypeError(`surface parity ${field} must be a normalized non-empty string`);
  }
  return value;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child, seen);
  return Object.freeze(value);
}
