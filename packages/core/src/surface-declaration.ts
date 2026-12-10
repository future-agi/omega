// The surface declaration — one concern: the SMALLEST thing a surface must state to become
// measurable, and the single act that turns it plus a live controller into an attestation.
//
// WHY THIS EXISTS (invariant 1):
// "a surface must not be assemblable without becoming measurable" was enforced only inside
// `@omega/agent-harness`'s `assembleSurface`. That put the invariant out of reach of the one surface
// the product sells: the MANAGED controller is built in `@omega/core`
// (`harness-os/managed/agent-loop/executor.ts`), `@omega/agent-harness` depends on core and never the
// reverse, so the one place managed assembles its controller was the one place that could not call
// the assembler. Managed was structurally incapable of attesting, not merely unmigrated.
//
// THE SHAPE: the CONTRACT sits low, the CONVENIENCE ASSEMBLER stays high.
//
//   - What a surface must DECLARE ({@link OmegaSurfaceDeclaration}) and how a declaration becomes an
//     attestation ({@link attestOmegaSurface}) live here, beside
//     `execution-composition-attestation.ts`, whose output every fact below is derived from or stated
//     against.
//   - How a surface is BUILT — `OmegaSurfaceBinding`, `assembleSurface`, the organ wiring, the
//     harness profile catalogue — stays in `@omega/agent-harness`. Moving that down would drag
//     `HarnessProfile`/`buildOrgans`/`profiles.ts` into the kernel to serve one caller, which is the
//     monolith the module discipline exists to prevent.
//
// WHY NOT INVERT WITH AN INTERFACE CORE DEFINES AND THE HARNESS IMPLEMENTS: that puts the EMITTER
// above the type it EMITS. Managed would still need to name `SurfaceParityAttestation` at the low
// level to produce one, so the inversion buys an indirection and solves nothing that moving the
// vocabulary does not already solve.
//
// A DECLARATION IS NOT A LEVELLING DEVICE. Every field can state an ASYMMETRY, and two of them
// (`declaredDivergences`, and `unknown` on any fact) exist precisely so a surface can say "I am
// different here, on purpose" or "I cannot establish this" instead of guessing a value that would
// make two unlike surfaces compare equal.

import {
  createCanonicalOmegaExecutionCompositionAttestation,
  type CanonicalOmegaExecutionCompositionAttestation,
  type CreateCanonicalOmegaExecutionCompositionAttestationInput
} from "./execution-composition-attestation.js";
import type { SurfaceOrganPosture } from "./surface-organ-posture.js";
import {
  createSurfaceParityAttestation,
  surfaceParityAttestationFromExecutionComposition,
  unknownSurfaceFact,
  type SurfaceBrowserOriginPolicy,
  type SurfaceDeclaredDivergence,
  type SurfaceParityAttestation,
  type SurfaceParityValue,
  type SurfaceSandboxRestrictions,
  type SurfaceSocietyMode,
  type SurfaceVerifierIdentity
} from "./surface-parity-attestation.js";

/**
 * The tool whose presence alone proves society is reachable INSIDE the agent envelope, which is why
 * a surface is never allowed to overrule it.
 */
const DELEGATE_SOCIETY_TOOL_NAME = "delegate_to_society";

/**
 * The six facts `OmegaExecutionCompositionAttestation` cannot express, plus the surface's own name
 * and the differences it states are decisions.
 *
 * Every field is REQUIRED except the two that are genuinely derivable elsewhere. There is no default
 * for any of them, because a default here is a guess about what an agent refuses, verifies or caps —
 * exactly the silent assertion the whole one-harness program exists to stop.
 */
export interface OmegaSurfaceDeclaration {
  /** `tui`, `local-tui`, `managed-agent-goal`, `bench`, … Defaults to the composition's own name. */
  readonly surfaceId?: string;
  /**
   * `unrestricted` (no policy object is built, so every URL passes) and `allowlist` with zero origins
   * (a fail-closed product default) are OPPOSITES that the composition's `tools.inventoryHash` cannot
   * tell apart.
   */
  readonly browserOriginPolicy: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
  /**
   * What the sandbox actually REFUSES.
   *
   * The composition carries `sandbox.kind`, which reads `runtime-sandbox-factory` on an `rm`-denying
   * and an `rm`-permitting sandbox alike. MEASURED: the same file survives on the TUI and is deleted
   * on managed while both attestations called the two sandboxes equal.
   */
  readonly sandboxRestrictions: SurfaceParityValue<SurfaceSandboxRestrictions>;
  /** Whether the flagship component stack was built for this dispatch. No composition field carries it. */
  readonly organPosture: SurfaceParityValue<SurfaceOrganPosture>;
  /** The verifier that ACTUALLY runs, after substitutions and after an unavailable isolated attempt. */
  readonly verifier: SurfaceParityValue<SurfaceVerifierIdentity>;
  /** Bound into `controller.fingerprint` but not readable from it: two caps differ only as digests. */
  readonly maxTurns: SurfaceParityValue<number>;
  /**
   * Optional ONLY because a mounted `delegate_to_society` proves `delegate-tool` on its own — and
   * when that tool is mounted this field is IGNORED rather than trusted, so no surface can relabel a
   * reachable society as off. With the tool absent, omitting this yields `unknown`, never `off`.
   */
  readonly societyMode?: SurfaceParityValue<SurfaceSocietyMode>;
  /**
   * Differences from other surfaces this one states are DECISIONS rather than drift.
   *
   * A declaration removes NOTHING from any report: the divergence is still compared, still listed,
   * and still makes two surfaces non-interchangeable. It records that somebody decided, which is the
   * difference between a gate that can be left switched on and one that fires on every run.
   */
  readonly declaredDivergences?: readonly SurfaceDeclaredDivergence[];
}

export interface AttestOmegaSurfaceInput {
  readonly declaration: OmegaSurfaceDeclaration;
  /** Exactly what `createCanonicalOmegaExecutionCompositionAttestation` needs. Forwarded verbatim. */
  readonly composition: CreateCanonicalOmegaExecutionCompositionAttestationInput;
}

/**
 * The attestation, and the sealed composition observation it was derived from when one exists.
 *
 * `attestation` is never optional and never absent — that is invariant 1 made structural. When the
 * strict composition identity cannot be sealed, the five facts it would have supplied are reported
 * `unknown` with the sealing failure as their stated reason, and `executionComposition` is absent.
 */
export interface AttestedOmegaSurface {
  readonly attestation: SurfaceParityAttestation;
  readonly executionComposition?: CanonicalOmegaExecutionCompositionAttestation;
}

/**
 * Turn a declaration plus a live controller into the record of what was composed.
 *
 * This is the ONE implementation. `assembleSurface` (`@omega/agent-harness`) calls it for the TUI and
 * the benchmark arm; the managed executor calls it directly. Before it existed the logic lived inside
 * `assembleSurface`, which is why a surface built below that package could not have it at all.
 *
 * It never REFUSES to return an attestation. A surface whose composition cannot be sealed still runs
 * — declining to produce a runnable because a bookkeeping record failed would change what a surface
 * DOES — but it also cannot claim a fact it did not establish.
 */
export function attestOmegaSurface(input: AttestOmegaSurfaceInput): AttestedOmegaSurface {
  const declaration = input.declaration;
  const composition = input.composition;
  const surfaceId = declaration.surfaceId ?? composition.surface.surfaceName;
  // A mounted delegate tool is PROOF, and proof outranks a declaration. Dropping the surface's own
  // value here (rather than passing it and letting the projection throw) is what lets a surface
  // declare its steady-state mode without having to re-derive it per dispatch.
  const delegateMounted = composition.mountedToolNames.includes(DELEGATE_SOCIETY_TOOL_NAME);
  const societyMode = delegateMounted ? undefined : declaration.societyMode;

  let executionComposition: CanonicalOmegaExecutionCompositionAttestation | undefined;
  let attestation: SurfaceParityAttestation;
  try {
    executionComposition = createCanonicalOmegaExecutionCompositionAttestation(composition);
    attestation = surfaceParityAttestationFromExecutionComposition({
      attestation: executionComposition,
      surfaceId,
      browserOriginPolicy: declaration.browserOriginPolicy,
      sandboxRestrictions: declaration.sandboxRestrictions,
      organPosture: declaration.organPosture,
      verifier: declaration.verifier,
      maxTurns: declaration.maxTurns,
      ...(societyMode !== undefined ? { societyMode } : {}),
      ...(declaration.declaredDivergences !== undefined
        ? { declaredDivergences: declaration.declaredDivergences }
        : {})
    });
  } catch (error) {
    executionComposition = undefined;
    attestation = unsealedSurfaceAttestation(declaration, surfaceId, composition, error);
  }

  return Object.freeze({
    attestation,
    ...(executionComposition !== undefined ? { executionComposition } : {})
  });
}

/**
 * The five controller-derived facts reported `unknown` with one shared reason, alongside the six the
 * declaration establishes without a controller.
 *
 * `sandboxRestrictions`, `organPosture`, `verifier`, `maxTurns`, `browserOriginPolicy` and
 * `societyMode` all survive an unsealed composition: none is derived from the controller. They are
 * the surface's own statements and they stay true when the identity cannot be sealed.
 */
function unsealedSurfaceAttestation(
  declaration: OmegaSurfaceDeclaration,
  surfaceId: string,
  composition: CreateCanonicalOmegaExecutionCompositionAttestationInput,
  error: unknown
): SurfaceParityAttestation {
  const reason =
    "the live execution-composition observation could not be sealed for this assembly: " +
    errorText(error);
  return createSurfaceParityAttestation({
    surface: {
      id: surfaceId,
      presentationMode: composition.surface.presentationMode,
      transportMode: composition.surface.transportMode
    },
    facts: {
      promptHash: unknownSurfaceFact<string>(reason),
      toolInventoryHash: unknownSurfaceFact<string>(reason),
      approvalMode: unknownSurfaceFact<string>(reason),
      sandboxClass: unknownSurfaceFact<string>(reason),
      memoryMode: unknownSurfaceFact<string>(reason),
      browserOriginPolicy: declaration.browserOriginPolicy,
      sandboxRestrictions: declaration.sandboxRestrictions,
      organPosture: declaration.organPosture,
      verifier: declaration.verifier,
      societyMode:
        declaration.societyMode ??
        unknownSurfaceFact<SurfaceSocietyMode>(
          "the composition could not be sealed, so a mounted delegate_to_society tool cannot be " +
            "observed, and this surface declared no society mode of its own"
        ),
      maxTurns: declaration.maxTurns
    },
    source: { kind: "declared" },
    ...(declaration.declaredDivergences !== undefined
      ? { declaredDivergences: declaration.declaredDivergences }
      : {})
  });
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length === 0 ? "no failure detail was reported" : normalized;
}
