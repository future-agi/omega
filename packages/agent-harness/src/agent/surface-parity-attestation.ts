// Surface parity attestation — RE-EXPORT plus the ONE member that genuinely needs a harness type.
//
// The eleven compared facts, the known/unknown value, the attestation and its constructors moved to
// `@omega/core` (`core/src/surface-parity-attestation.ts`). That module's header carries the full
// argument; the short version is that the MANAGED controller is built inside `@omega/core`, and a
// type defined here could never be named there, so managed was structurally incapable of attesting
// rather than merely unmigrated.
//
// This path is kept verbatim because `assemble-surface.ts`, `surface-binding.ts`,
// `bench-surface-binding.ts`, `surface-parity-gate.ts`, the TUI's binding and their tests all import
// from it. A contract that moves must not move its call sites.
//
// WHAT STAYED: `surfaceParityFactsFromHarnessComposition` reads three facts off a `HarnessProfile`.
// The profile catalogue is a harness concept and must not descend into core, so the ADAPTER lives
// here while the VOCABULARY it speaks lives below.

import { knownSurfaceFact, type SurfaceParityFacts, type SurfaceVerifierIdentity } from "@omega/core";

import type { HarnessProfile } from "./profiles.js";
import type { HarnessExecutedVerificationIdentity } from "./runtime-composition.js";

export {
  OMEGA_SURFACE_PARITY_PROTOCOL,
  SURFACE_PARITY_COMPARED_FACTS,
  canonicalSurfaceSandboxRestrictions,
  createSurfaceParityAttestation,
  knownSurfaceFact,
  normalizeDeclaredDivergences,
  renderSurfaceFact,
  surfaceParityAttestationFromExecutionComposition,
  unknownSurfaceFact
} from "@omega/core";

export type {
  CreateSurfaceParityAttestationInput,
  SurfaceBrowserOriginPolicy,
  SurfaceDeclaredDivergence,
  SurfaceParityAttestation,
  SurfaceParityAttestationFromExecutionCompositionInput,
  SurfaceParityAttestationSource,
  SurfaceParityDescriptor,
  SurfaceParityFactName,
  SurfaceParityFacts,
  SurfaceParityValue,
  SurfaceSandboxRestrictions,
  SurfaceSocietyMode,
  SurfaceVerifierIdentity
} from "@omega/core";

export interface SurfaceParityHarnessCompositionInput {
  readonly profile: HarnessProfile;
  /** `HarnessRuntimeComposition.provenance.executedVerification` / `HarnessAgentHandle.composition`. */
  readonly executedVerification: HarnessExecutedVerificationIdentity;
}

/**
 * Read the three facts a `HarnessRuntimeComposition` genuinely determines. This is what lets the
 * benchmark path state its verifier posture and turn cap without a literal — the profile IS the
 * assembly, so a bench arm and a product arm can be compared on the values they actually run.
 */
export function surfaceParityFactsFromHarnessComposition(
  input: SurfaceParityHarnessCompositionInput
): Pick<SurfaceParityFacts, "verifier" | "maxTurns" | "societyMode"> {
  const adversarialVerify = input.profile.organs.adversarialVerify;
  const mode: SurfaceVerifierIdentity["mode"] =
    adversarialVerify === false
      ? "none"
      : adversarialVerify.mode === "executed_spec"
        ? "executed-spec"
        : "model-skeptic";
  return {
    verifier: knownSurfaceFact({
      mode,
      isolationUnavailable: input.executedVerification.isolationUnavailable,
      implementationId: input.executedVerification.verifierImplementationId
    }),
    maxTurns: knownSurfaceFact(input.profile.maxTurns),
    // The harness decomposes and drives members itself (create-harness-agent.ts:365-386 routes to
    // runSocietyTask / runVerifiedSocietyTask); it mounts no `delegate_to_society` tool.
    societyMode: knownSurfaceFact(input.profile.society === false ? "off" : "orchestrated")
  };
}
