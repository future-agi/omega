import {
  OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION as CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE as CORE_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED as CORE_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED,
  appendCompletionInstructions,
  type CanonicalResolvedRuntimeManifest
} from "@omega/core";
import {
  assertDeclaredIsolationPolicy,
  buildOrgans as buildProfileOrgans,
  type BuildOrgansOptions,
  type OrganWiring
} from "./organs.js";
import { alphaParityProfile, DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION, fullProfile, resolveCostOptions, type HarnessProfile } from "./profiles.js";
import {
  createHarnessResolvedRuntimeManifest,
  hashOmegaAgentCompositionJson,
  type HarnessResolvedRuntimeManifestInput,
  type OmegaAgentCompositionJsonValue
} from "./parity.js";

/** Package-owned composition used by local, managed, and benchmark runtimes. */
export const OMEGA_HARNESS_RUNTIME_COMPOSITION_PROTOCOL =
  "omega-agent-harness-runtime-composition/v1" as const;

/** Static reference schema for alpha runtime composition. It contains no run result or proof claim. */
export const OMEGA_ALPHA_RUNTIME_COMPOSITION_REFERENCE_PROTOCOL =
  "omega-alpha-runtime-composition-reference/v1" as const;

/** Canonical implementation used by release-safe local/TUI Docker workspace snapshots. */
export const OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION =
  CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION;
/**
 * Both moved to `@omega/core`, because the substitution each one NAMES is core's: `runtime.ts`
 * installs an always-accepting verdict stub when the verifier sandbox cannot stage a disposable
 * isolated attempt. Managed had to be able to state the same two identities from inside core, and one
 * name with two definitions would have been a worse outcome than the deadlock. Re-exported verbatim so
 * every existing import keeps working.
 */
export const OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE =
  CORE_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE;
export const OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED =
  CORE_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED;

export interface HarnessExecutedVerificationIdentity {
  readonly isolationUnavailable: "abstain" | "block" | "not-applicable";
  readonly verifierImplementationId: string;
}

export interface HarnessRuntimeCompositionProvenance {
  readonly protocol: typeof OMEGA_HARNESS_RUNTIME_COMPOSITION_PROTOCOL;
  readonly profileId: string;
  readonly profileFingerprint: string;
  readonly executedVerification: HarnessExecutedVerificationIdentity;
}

/** Static alpha profile and verifier wiring. This does not attest to any completed task. */
export interface AlphaRuntimeCompositionReference {
  readonly protocol: typeof OMEGA_ALPHA_RUNTIME_COMPOSITION_REFERENCE_PROTOCOL;
  readonly profileId: ReturnType<typeof alphaParityProfile>["id"];
  readonly compositionFingerprint: string;
  readonly executedVerification: HarnessExecutedVerificationIdentity;
}

export type HarnessRuntimeOrganOptions = Omit<BuildOrgansOptions, "organs">;
export type HarnessRuntimeManifestOptions = Omit<
  HarnessResolvedRuntimeManifestInput,
  "profile" | "executedVerificationIdentity"
>;

export interface HarnessRuntimeComposition {
  readonly provenance: HarnessRuntimeCompositionProvenance;
  readonly profile: HarnessProfile;
  readonly maxTurns: number;
  readonly toolConcurrency: number;
  readonly completionInstructions?: string;
  readonly composeInstructions: (instructions: string) => string;
  readonly buildOrgans: (options: HarnessRuntimeOrganOptions) => OrganWiring;
  readonly createResolvedRuntimeManifest: (
    options: HarnessRuntimeManifestOptions
  ) => CanonicalResolvedRuntimeManifest;
}

export interface AlphaParityRuntimeComposition extends HarnessRuntimeComposition {
  readonly profile: ReturnType<typeof alphaParityProfile>;
  readonly reference: AlphaRuntimeCompositionReference;
}

/** Build a static alpha composition reference from already-resolved package provenance. */
export function createAlphaRuntimeCompositionReference(
  provenance: HarnessRuntimeCompositionProvenance
): AlphaRuntimeCompositionReference {
  if (provenance.profileId !== alphaParityProfile().id) {
    throw new Error("alpha runtime composition references require the alpha parity profile");
  }
  const executedVerification = Object.freeze({ ...provenance.executedVerification });
  assertExecutedVerificationIdentity(alphaParityProfile(), executedVerification);
  if (executedVerification.isolationUnavailable !== "block") {
    throw new Error("alpha runtime composition references require fail-closed isolated verification");
  }
  if (!/^[0-9a-f]{64}$/.test(provenance.profileFingerprint)) {
    throw new Error("alpha runtime composition references require a lowercase composition fingerprint");
  }
  return Object.freeze({
    protocol: OMEGA_ALPHA_RUNTIME_COMPOSITION_REFERENCE_PROTOCOL,
    profileId: provenance.profileId as ReturnType<typeof alphaParityProfile>["id"],
    compositionFingerprint: provenance.profileFingerprint,
    executedVerification
  });
}

export function createHarnessRuntimeComposition(options: {
  readonly profile?: HarnessProfile;
  readonly executedVerificationIdentity?: HarnessExecutedVerificationIdentity;
} = {}): HarnessRuntimeComposition {
  const profile = options.profile ?? fullProfile();
  const executedVerification = options.executedVerificationIdentity ?? defaultExecutedVerificationIdentity(profile);
  assertExecutedVerificationIdentity(profile, executedVerification);
  const frozenExecutedVerification = Object.freeze({ ...executedVerification });
  const provenance = Object.freeze({
    protocol: OMEGA_HARNESS_RUNTIME_COMPOSITION_PROTOCOL,
    profileId: profile.id,
    profileFingerprint: hashOmegaAgentCompositionJson(
      profileIdentityDocument(profile, frozenExecutedVerification)
    ),
    executedVerification: frozenExecutedVerification
  });

  return Object.freeze({
    provenance,
    profile,
    maxTurns: profile.maxTurns,
    toolConcurrency: profile.toolConcurrency,
    ...(profile.completionInstructions !== undefined
      ? { completionInstructions: profile.completionInstructions }
      : {}),
    composeInstructions: (instructions: string): string =>
      appendCompletionInstructions(instructions, profile.completionInstructions),
    buildOrgans: (organOptions: HarnessRuntimeOrganOptions): OrganWiring =>
      buildProfileOrgans({
        ...organOptions,
        organs: profile.organs,
        ...(frozenExecutedVerification.isolationUnavailable === "not-applicable"
          ? {}
          : { executedVerificationIsolationPolicy: frozenExecutedVerification.isolationUnavailable })
      }),
    createResolvedRuntimeManifest: (
      manifestOptions: HarnessRuntimeManifestOptions
    ): CanonicalResolvedRuntimeManifest =>
      createHarnessResolvedRuntimeManifest({
        ...manifestOptions,
        profile,
        executedVerificationIdentity: frozenExecutedVerification
      })
  });
}

/** The cost options a profile sets away from their defaults. */
function costOptionIdentity(profile: HarnessProfile): Record<string, unknown> {
  const cost = resolveCostOptions(profile);
  return {
    ...(cost.toolLoading !== "deferred" ? { toolLoading: cost.toolLoading } : {}),
    ...(cost.contextOverflowRefillFraction !== DEFAULT_CONTEXT_OVERFLOW_REFILL_FRACTION ? { contextOverflowRefillFraction: cost.contextOverflowRefillFraction } : {}),
    ...(!cost.compactTurnHints ? { compactTurnHints: false } : {}),
    ...(!cost.cacheSafeOverflowTrim ? { cacheSafeOverflowTrim: false } : {})
  };
}

/** The alpha product/TUI/managed/benchmark composition with fail-closed verifier identity. */
export function createAlphaParityRuntimeComposition(): AlphaParityRuntimeComposition {
  const composition = createHarnessRuntimeComposition({
    profile: alphaParityProfile(),
    executedVerificationIdentity: {
      isolationUnavailable: "block",
      verifierImplementationId: OMEGA_CORE_DOCKER_EXECUTED_VERIFIER_IMPLEMENTATION
    }
  });

  const reference = createAlphaRuntimeCompositionReference(composition.provenance);

  return Object.freeze({
    ...composition,
    profile: composition.profile as ReturnType<typeof alphaParityProfile>,
    reference
  });
}

function profileIdentityDocument(
  profile: HarnessProfile,
  executedVerification: HarnessExecutedVerificationIdentity
): OmegaAgentCompositionJsonValue {
  return jsonValue({
    id: profile.id,
    maxTurns: profile.maxTurns,
    toolConcurrency: profile.toolConcurrency,
    completionInstructionsHash: hashOmegaAgentCompositionJson(profile.completionInstructions ?? null),
    verificationMode: profile.verificationMode ?? null,
    webSearch: profile.webSearch,
    // Only when set, so the fingerprints of profiles that never set it do not move.
    ...(profile.toolOutputChars !== undefined ? { toolOutputChars: profile.toolOutputChars } : {}),
    ...(profile.compactToolDefinitions === true ? { compactToolDefinitions: true } : {}),
    // Opt-in (off unless `true`); absent or `false` leaves the key out, so existing profile fingerprints do not move.
    ...(profile.writeGuard === true ? { writeGuard: true } : {}),
    // The cost options are on by default, so only an opt-out (or another explicit value) enters the identity: a profile that
    // keeps the defaults keeps its fingerprint.
    ...costOptionIdentity(profile),
    ...(profile.pythonSession !== undefined ? { pythonSession: profile.pythonSession } : {}),
    ...(profile.verifyBeforeFinish !== undefined ? { verifyBeforeFinish: profile.verifyBeforeFinish } : {}),
    ...(profile.verifyGate !== undefined ? { verifyGate: profile.verifyGate } : {}),
    ...(profile.completionAudit === true ? { completionAudit: true } : {}), ...(profile.carryGoalStack === true ? { carryGoalStack: true } : {}),
    ...(profile.dedupeIdenticalMutations === true ? { dedupeIdenticalMutations: true } : {}),
    ...(profile.rawStringToolResults === true ? { rawStringToolResults: true } : {}),
    ...(profile.strictAllowedTools === true ? { strictAllowedTools: true } : {}),
    ...(profile.preWriteVerify !== undefined && profile.preWriteVerify !== false ? { preWriteVerify: profile.preWriteVerify } : {}),
    organs: profile.organs,
    governance: profile.governance,
    memoryMode: profile.memory.persistDir === undefined ? "fresh-per-task" : "durable-cross-task",
    society: profile.society,
    executedVerification
  });
}

/**
 * The profile's OWN declared policy for an unavailable isolated verifier, or `undefined` when the
 * profile runs no executed-spec verifier at all.
 *
 * Reading the declared policy replaces a `profile.id === alphaParityProfile().id ? "block" : "abstain"` string comparison.
 * That comparison meant renaming a profile — which is what the managed/chat composition does when it
 * re-ids alpha's components as `managed-v1` — silently disarmed the fail-closed verifier gate. The policy
 * is now read from the composition it belongs to, so a rename cannot arm or disarm anything.
 */
export function declaredExecutedVerificationIsolationPolicy(
  profile: HarnessProfile
): "abstain" | "block" | undefined {
  const adversarialVerify = profile.organs.adversarialVerify;
  if (adversarialVerify === false || adversarialVerify.mode !== "executed_spec") {
    return undefined;
  }
  return adversarialVerify.isolationUnavailable;
}

/**
 * Refuse an explicit host-supplied policy that contradicts the profile's declaration. The host may
 * choose the verifier IMPLEMENTATION; it may not quietly re-decide the fail-open/fail-closed posture.
 */
export function assertDeclaredExecutedVerificationIsolationPolicy(
  profile: HarnessProfile,
  supplied: "abstain" | "block" | undefined
): "abstain" | "block" | undefined {
  const declared = declaredExecutedVerificationIsolationPolicy(profile);
  return declared === undefined ? undefined : assertDeclaredIsolationPolicy(declared, supplied);
}

function defaultExecutedVerificationIdentity(profile: HarnessProfile): HarnessExecutedVerificationIdentity {
  const declared = declaredExecutedVerificationIsolationPolicy(profile);
  if (declared === undefined) {
    return { isolationUnavailable: "not-applicable", verifierImplementationId: "not-applicable" };
  }
  return {
    isolationUnavailable: declared,
    verifierImplementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
  };
}

function assertExecutedVerificationIdentity(
  profile: HarnessProfile,
  identity: HarnessExecutedVerificationIdentity
): void {
  const declared = declaredExecutedVerificationIsolationPolicy(profile);
  if (declared === undefined) {
    if (
      identity.isolationUnavailable !== "not-applicable" ||
      identity.verifierImplementationId !== "not-applicable"
    ) {
      throw new Error("non-executed profiles must use the not-applicable verifier identity");
    }
    return;
  }
  if (identity.isolationUnavailable === "not-applicable") {
    throw new Error("executed-spec profiles must declare an isolation acceptance policy");
  }
  if (identity.isolationUnavailable !== declared) {
    throw new Error(
      `profile "${profile.id}" declares executed-verification isolation policy "${declared}"; ` +
        `refusing a contradicting "${identity.isolationUnavailable}"`
    );
  }
  if (
    identity.verifierImplementationId.length === 0 ||
    identity.verifierImplementationId.trim() !== identity.verifierImplementationId
  ) {
    throw new Error("executed verifier implementation id must be a non-empty, trimmed string");
  }
}

function jsonValue(value: unknown): OmegaAgentCompositionJsonValue {
  return JSON.parse(JSON.stringify(value)) as OmegaAgentCompositionJsonValue;
}
