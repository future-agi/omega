// Bench surface attestation — one concern: for ONE benchmark attempt, record the composition that
// attempt actually ran on, so a stored number and the assembly that produced it travel together.
//
// WHY THIS EXISTS (the surface audit):
//   - §4 invariant 1 requires EVERY surface to emit an `ExecutionCompositionAttestation`, and records
//     that the benchmark emitted none. Only the managed executor and the TUI did.
//   - §1 reference column and §5 contradiction 2 show "the benchmark" is not one composition:
//     `createHarnessAgent` defaults to `fullProfile()` (10,000 turns, model-skeptic verifier, no
//     completion instructions) while `alphaParityProfile()` is unbounded turns, executed-spec, and
//     fail-closed. Two published numbers from this one entry point are not mutually comparable until
//     each says which arm it ran.
//
// Nothing here decides anything. It observes, and where it cannot observe it says `unknown` with the
// reason — never a plausible default. Every function is TOTAL: a benchmark attempt must never fail,
// change its answer, or change its score because a bookkeeping record could not be built.

import { OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED } from "./runtime-composition.js";
import {
  createCanonicalOmegaExecutionCompositionAttestation,
  type AgentSpec,
  type CanonicalAgentController,
  type JsonValue,
  type OmegaExecutionCompositionAttestation,
  type OmegaExecutionCompositionSurface
} from "@omega/core";

import type { HarnessProfile } from "./profiles.js";
import type { HarnessExecutedVerificationIdentity } from "./runtime-composition.js";
import {
  createSurfaceParityAttestation,
  knownSurfaceFact,
  surfaceParityAttestationFromExecutionComposition,
  surfaceParityFactsFromHarnessComposition,
  unknownSurfaceFact,
  type SurfaceBrowserOriginPolicy,
  type SurfaceParityAttestation,
  type SurfaceParityFacts,
  type SurfaceParityValue,
  type SurfaceSocietyMode,
  type SurfaceDeclaredDivergence,
  type SurfaceSandboxRestrictions,
  type SurfaceVerifierIdentity
} from "./surface-parity-attestation.js";
import type { SurfaceOrganPosture } from "./surface-organ-posture.js";

/**
 * The surface identity of `createHarnessAgent`.
 *
 * Deliberately NOT called "bench": the audit (§B4) found at least three other benchmark-adjacent
 * compositions in this repo pair (`omega code-worker`, the TUI's `benchmarkIsolation` path,
 * `createAlphaParityReleaseAgent`). This names the one composition root this module can observe.
 */
/** The tool whose presence alone proves society is reachable inside the agent envelope. */
const DELEGATE_SOCIETY_TOOL_NAME = "delegate_to_society";

export const BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE: OmegaExecutionCompositionSurface =
  Object.freeze({
    surfaceName: "bench-harness",
    presentationMode: "non-interactive-batch/v1",
    transportMode: "in-process-agent-runner/v1"
  } as const);

export interface ObserveBenchSurfaceCompositionInput {
  /** The live controller that will execute this attempt. Observed pre-dispatch, never re-created. */
  readonly controller: CanonicalAgentController;
  /** The exact spec handed to the controller. */
  readonly agentSpec: AgentSpec;
  /** Exact tool names mounted for this attempt (after `allowedTools` narrowing). */
  readonly mountedToolNames: readonly string[];
  /** Stable id of this attempt (the bench task id). */
  readonly executionId: string;
  readonly profile: HarnessProfile;
  /**
   * The EFFECTIVE verifier identity for THIS attempt — after the isolated-verifier preflight, not the
   * profile's declaration. A profile can declare `executed_spec` and still run with no isolated
   * attempt available under an `abstain` posture; that difference is the audit's single largest
   * transfer break (§3), so it is recorded per attempt.
   */
  readonly executedVerification: HarnessExecutedVerificationIdentity;
  /**
   * `task.maxTurns ?? profile.maxTurns` — the cap the loop actually ran under. Reading
   * `profile.maxTurns` here instead would report a literal the attempt did not obey whenever a bench
   * adapter overrides it per task.
   */
  readonly effectiveMaxTurns: number;
  /** structured effective route facts. */
  readonly modelRoute: JsonValue;
  /** structured memory binding facts. */
  readonly memoryContext: JsonValue;
  /** structured society routing facts. */
  readonly societyDeclaration: JsonValue;
  /** structured sandbox binding identity. */
  readonly sandboxIdentity: JsonValue;
  /** See {@link benchBrowserOriginPolicy}. */
  readonly browserOriginPolicy: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
  /**
   * What the attempt's sandbox refuses. REQUIRED and never defaulted: the harness composes its own
   * sandbox for most attempts but accepts a host-supplied one (`sandboxFor`), and guessing "denies
   * nothing" for a host sandbox would state the most permissive posture as an established fact.
   */
  readonly sandboxRestrictions: SurfaceParityValue<SurfaceSandboxRestrictions>;
  /** Whether the profile's component stack was built. Bench profiles declare components, so this is `flagship`. */
  readonly organPosture: SurfaceParityValue<SurfaceOrganPosture>;
  /** Differences from other surfaces this attempt states are decisions rather than drift. */
  readonly declaredDivergences?: readonly SurfaceDeclaredDivergence[];
}

export interface BenchSurfaceComposition {
  /** The nine audited facts, for `surface-parity-gate.ts`. Always present. */
  readonly surfaceParity: SurfaceParityAttestation;
  /**
   * The strict composition identity — the AUTHORITY the transfer gate requires
   * (`compareOmegaExecutionCompositionAttestations`). Absent only when it could not be sealed, in
   * which case `surfaceParity` says so on every fact it would have supplied.
   */
  readonly executionComposition?: OmegaExecutionCompositionAttestation;
}

/**
 * The browser origin policy the harness can honestly establish from its own assembly.
 *
 * `buildHarnessToolkit` mounts core's file/shell/search tools and nothing else — there is no browser
 * in it. So with no host-injected tools, "no browser was reachable" is a fact about an inventory this
 * module composed, not a guess. The moment a host injects tools through `extraTools`/`extraToolsFor`,
 * the harness holds `ToolDefinition`s only: it cannot read the provider's `allowedOrigins`, and the
 * audit (§1 Browser row) showed `undefined` (open web) and `Object.freeze([])` (deny-all) are
 * opposites that both look like "a browser tool is mounted". That is reported `unknown`.
 */
export function benchBrowserOriginPolicy(
  hostSuppliedToolNames: readonly string[]
): SurfaceParityValue<SurfaceBrowserOriginPolicy> {
  if (hostSuppliedToolNames.length === 0) {
    return knownSurfaceFact<SurfaceBrowserOriginPolicy>({ kind: "no-browser" });
  }
  return unknownSurfaceFact(
    "the benchmark host injected tools through extraTools/extraToolsFor " +
      `(${describeNames(hostSuppliedToolNames)}); the harness receives tool definitions only and ` +
      "cannot read a browser provider's allowedOrigins policy from them, and an unrestricted " +
      "policy is indistinguishable from a deny-all one at the definition layer"
  );
}

/**
 * Observe the composition of one benchmark attempt, pre-dispatch.
 *
 * TOTAL by construction: any failure degrades to an attestation whose facts are `unknown` with the
 * failure as their stated reason. It never throws.
 */
export function observeBenchSurfaceComposition(
  input: ObserveBenchSurfaceCompositionInput
): BenchSurfaceComposition {
  const harnessFacts = harnessSuppliedFacts(input);
  let executionComposition: OmegaExecutionCompositionAttestation;
  try {
    executionComposition = createCanonicalOmegaExecutionCompositionAttestation({
      controller: input.controller,
      agent: input.agentSpec,
      mountedToolNames: input.mountedToolNames,
      executionId: input.executionId,
      surface: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE,
      modelRoute: input.modelRoute,
      memoryContext: input.memoryContext,
      societyDeclaration: input.societyDeclaration,
      sandboxIdentity: input.sandboxIdentity,
      rsi: {
        // OrganWiring (organs.ts) carries no RSI organ and the harness passes none, so this is an
        // observation of an absent binding, not a policy choice.
        enabled: false,
        state: { mode: "not-mounted-in-agent-harness-composition" }
      }
    });
  } catch (error) {
    return {
      surfaceParity: harnessOnlyAttestation(
        harnessFacts,
        input,
        "the live execution-composition observation could not be sealed for this attempt: " +
          errorText(error)
      )
    };
  }

  // A host CAN inject `delegate_to_society` through `extraTools`. The composition proves that on its
  // own, and `surfaceParityAttestationFromExecutionComposition` refuses any other society mode
  // alongside it — so the profile-derived value is withheld and the single owner of that derivation
  // decides, instead of two sources contradicting each other.
  const societyModeSupplied = input.mountedToolNames.includes(DELEGATE_SOCIETY_TOOL_NAME)
    ? undefined
    : harnessFacts.societyMode;
  try {
    return {
      executionComposition,
      surfaceParity: surfaceParityAttestationFromExecutionComposition({
        attestation: executionComposition,
        surfaceId: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.surfaceName,
        browserOriginPolicy: input.browserOriginPolicy,
        sandboxRestrictions: input.sandboxRestrictions,
        organPosture: input.organPosture,
        verifier: harnessFacts.verifier,
        maxTurns: harnessFacts.maxTurns,
        ...(societyModeSupplied !== undefined ? { societyMode: societyModeSupplied } : {}),
        ...(input.declaredDivergences !== undefined
          ? { declaredDivergences: input.declaredDivergences }
          : {})
      })
    };
  } catch (error) {
    return {
      executionComposition,
      surfaceParity: harnessOnlyAttestation(
        harnessFacts,
        input,
        "the sealed execution composition could not be projected onto the audited surface facts: " +
          errorText(error)
      )
    };
  }
}

type HarnessSuppliedFacts = Pick<SurfaceParityFacts, "verifier" | "maxTurns" | "societyMode">;

/**
 * The three facts the harness composition determines by itself: they come from the profile and the
 * per-attempt verifier identity, not from the controller.
 */
function harnessSuppliedFacts(input: ObserveBenchSurfaceCompositionInput): HarnessSuppliedFacts {
  let verifier: SurfaceParityValue<SurfaceVerifierIdentity>;
  let societyMode: SurfaceParityValue<SurfaceSocietyMode>;
  try {
    const fromProfile = surfaceParityFactsFromHarnessComposition({
      profile: input.profile,
      executedVerification: input.executedVerification
    });
    verifier = fromProfile.verifier;
    // D1: a host-supplied executed verifier collapses to the constant
    // `omega-executed-verifier/unidentified-host/v1` — a real DockerSandbox and an always-accepting
    // no-op stub are indistinguishable, and the factory is in no composition field either, so the
    // strict comparator is equally blind. Emitting a value that LITERALLY means "unidentified" as an
    // established fact let two arms with genuinely different verifiers be ruled transferable — the
    // audit's largest transfer break, laundered by the gate meant to catch it. It is unknown.
    if (
      verifier.known &&
      verifier.value.implementationId === OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED
    ) {
      verifier = unknownSurfaceFact(
        "the executed verifier was supplied by the host and carries no implementation identity, so " +
          "a real isolated verifier cannot be told apart from an always-accepting stub"
      );
    }
    societyMode = fromProfile.societyMode;
  } catch (error) {
    const reason = `the harness profile could not be read: ${errorText(error)}`;
    verifier = unknownSurfaceFact(reason);
    societyMode = unknownSurfaceFact(reason);
  }
  // `fromProfile.maxTurns` is `profile.maxTurns`. The attempt may have overridden it, so the profile
  // value is discarded here in favour of the cap the loop was actually given.
  return { verifier, societyMode, maxTurns: effectiveMaxTurnsFact(input.effectiveMaxTurns) };
}

function effectiveMaxTurnsFact(value: number): SurfaceParityValue<number> {
  if (!Number.isSafeInteger(value) || value < 0) {
    return unknownSurfaceFact(
      `the effective turn cap for this attempt is not a non-negative safe integer (${String(value)})`
    );
  }
  return knownSurfaceFact(value);
}

/**
 * The five composition-identity facts reported `unknown` with one shared reason, alongside the facts
 * the harness established without the controller. Built from validated values and constants only, so
 * it cannot itself fail.
 */
function harnessOnlyAttestation(
  facts: HarnessSuppliedFacts,
  input: ObserveBenchSurfaceCompositionInput,
  reason: string
): SurfaceParityAttestation {
  try {
    return createSurfaceParityAttestation({
      surface: benchSurfaceDescriptor(),
      facts: {
        promptHash: unknownSurfaceFact(reason),
        toolInventoryHash: unknownSurfaceFact(reason),
        approvalMode: unknownSurfaceFact(reason),
        sandboxClass: unknownSurfaceFact(reason),
        memoryMode: unknownSurfaceFact(reason),
        browserOriginPolicy: input.browserOriginPolicy,
        // Neither is derived from the controller, so both survive a failure to seal one.
        sandboxRestrictions: input.sandboxRestrictions,
        organPosture: input.organPosture,
        verifier: facts.verifier,
        societyMode: facts.societyMode,
        maxTurns: facts.maxTurns
      },
      source: { kind: "declared" },
      ...(input.declaredDivergences !== undefined
        ? { declaredDivergences: input.declaredDivergences }
        : {})
    });
  } catch (error) {
    return unobservedBenchSurfaceAttestation(
      `${reason} (and the partial record was rejected: ${errorText(error)})`
    );
  }
}

/** Last resort: every fact unknown, one reason, built from string constants that cannot be rejected. */
function unobservedBenchSurfaceAttestation(reason: string): SurfaceParityAttestation {
  const text = reason.trim().length === 0 ? "unrecorded failure" : reason.trim();
  return createSurfaceParityAttestation({
    surface: benchSurfaceDescriptor(),
    facts: {
      promptHash: unknownSurfaceFact<string>(text),
      toolInventoryHash: unknownSurfaceFact<string>(text),
      approvalMode: unknownSurfaceFact<string>(text),
      browserOriginPolicy: unknownSurfaceFact<SurfaceBrowserOriginPolicy>(text),
      sandboxClass: unknownSurfaceFact<string>(text),
      sandboxRestrictions: unknownSurfaceFact<SurfaceSandboxRestrictions>(text),
      organPosture: unknownSurfaceFact<SurfaceOrganPosture>(text),
      verifier: unknownSurfaceFact<SurfaceVerifierIdentity>(text),
      memoryMode: unknownSurfaceFact<string>(text),
      societyMode: unknownSurfaceFact<SurfaceSocietyMode>(text),
      maxTurns: unknownSurfaceFact<number>(text)
    },
    source: { kind: "declared" }
  });
}

function benchSurfaceDescriptor(): {
  readonly id: string;
  readonly presentationMode: string;
  readonly transportMode: string;
} {
  return {
    id: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.surfaceName,
    presentationMode: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.presentationMode,
    transportMode: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.transportMode
  };
}

function describeNames(names: readonly string[]): string {
  const shown = names.slice(0, 8).join(", ");
  return names.length > 8 ? `${shown}, +${names.length - 8} more` : shown;
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length === 0 ? "no failure detail was reported" : normalized;
}
