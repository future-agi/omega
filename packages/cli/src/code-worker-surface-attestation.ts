// The code-worker chat surface's parity attestation — one concern: state, for ONE non-interactive
// worker run, the eleven facts the parity gate compares, and seal them against the canonical
// controller the run just built.
//
// WHY: the code-worker runtime
// was one of the five assemblies that could not attest — it constructed `new OmegaRuntime` raw,
// with no canonical controller at all, so it was structurally incapable of producing a canonical
// attestation rather than merely unmigrated. The fix is the one the managed executor blazed: the
// runtime options move VERBATIM into `createCanonicalAgentController` (which forwards them to the
// same `new OmegaRuntime` and derives the resolved-runtime manifest itself), and the attestation
// comes from `@omega/core`'s `attestOmegaSurface` with a DECLARATION of the six facts the
// composition identity cannot express.
//
// EVERY VALUE BELOW IS READ, NEVER GUESSED: the verifier identity is read off the same
// `adversarialVerify` branch the runtime received; the organ posture is read off the wiring; the
// sandbox restrictions come from the same `codeWorkerChatSandboxPolicy` object the sandbox was
// built from; `maxTurns` is read off the controller receipt, never restated.
//
// WHAT THIS IS NOT: not a levelling device. A code worker denies every approval (with --forge-governed only its
// forge's tools, forge_tool and improve_tool reach a person, and only at a terminal), its organ set is flag-driven,
// and its sandbox refuses a pattern list rather than the TUI's named denylist. All stated, none harmonised.

import {
  attestOmegaSurface,
  isExecutedSpecAdversarialVerify,
  knownSurfaceFact,
  surfaceOrganPostureFromWiring,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  type AdversarialVerifyRuntimeOptions,
  type AgentSpec,
  type SandboxShellConfinementMode,
  type AttestedOmegaSurface,
  type CanonicalAgentController,
  type JsonValue,
  type MemoryStore,
  type ModelProvider,
  type OmegaSurfaceDeclaration,
  type SurfaceDeclaredDivergence,
  type SurfaceParityValue,
  type SurfaceSandboxRestrictions,
  type SurfaceVerifierIdentity
} from "@omega/core";

/** The surface identity one code-worker run attests under. */
export const CODE_WORKER_SURFACE_DESCRIPTOR = Object.freeze({
  id: "local-code-worker",
  presentationMode: "cli-non-interactive/v1",
  transportMode: "local-controller/v1"
} as const);

/** Names the model-skeptic verifier this surface builds (`createModelAdversarialVerifier`). */
export const CODE_WORKER_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID =
  "omega-model-adversarial-verifier/code-worker-chat-runtime/v1" as const;

/** Names the state where no adversarial verifier is wired at all (flags or saved-session rule). */
export const CODE_WORKER_NO_VERIFIER_IMPLEMENTATION_ID =
  "omega-code-worker-no-adversarial-verifier/v1" as const;

/**
 * The controller-profile identity for one run's organ composition, in the chat idiom
 * (`chatControllerProfileId`): a stable caller-owned name for the composition actually wired.
 */
export function codeWorkerChatOrganProfileId(organs: Readonly<Record<string, unknown>>): string {
  const names = Object.keys(organs);
  if (names.length === 0) return "code-worker-lean/v1";
  return names.includes("toolForgeEngine") ? "code-worker-organs+forge/v1" : "code-worker-organs/v1";
}

/**
 * The verifier THIS run actually runs, read off the `adversarialVerify` option the runtime got.
 *
 * Read, never chosen. The `executed_spec` branch (`--executed-verify`) can only ever report the
 * always-accepting stub here: this surface supplies no `executedVerifierSandboxFactory`, so
 * `runtime.ts:1201` installs the unavailable-verifier verdict — the same honesty rule the managed
 * declaration applies.
 */
export function codeWorkerVerifierIdentity(
  adversarialVerify: AdversarialVerifyRuntimeOptions | undefined
): SurfaceVerifierIdentity {
  if (adversarialVerify === undefined) {
    return {
      mode: "none",
      isolationUnavailable: "not-applicable",
      implementationId: CODE_WORKER_NO_VERIFIER_IMPLEMENTATION_ID
    };
  }
  if (isExecutedSpecAdversarialVerify(adversarialVerify)) {
    return {
      mode: "executed-spec",
      isolationUnavailable: adversarialVerify.isolationUnavailable ?? "block",
      implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
    };
  }
  return {
    mode: "model-skeptic",
    isolationUnavailable: "not-applicable",
    implementationId: CODE_WORKER_MODEL_SKEPTIC_VERIFIER_IMPLEMENTATION_ID
  };
}

/**
 * What the code-worker sandbox actually REFUSES, from the same policy object the sandbox holds.
 *
 * The `commandApproval` gate (`sandbox.ts:612-628`) is non-interactive: anything it does not grade
 * `allowed` is BLOCKED before the command runs. Its `requireApprovalFor` patterns are therefore
 * name/pattern refusals in fact, and they are the only name-based refusals this sandbox has — the
 * risk-graded half (anything above `autoApproveMaxRisk`) has no string representation and stays
 * out of the list rather than being paraphrased.
 */
export function codeWorkerSandboxRestrictions(input: {
  readonly inheritEnv: boolean;
  readonly requireApprovalFor?: readonly string[];
  /** The policy's `confineShell` (`--confine-shell`, default `auto`); absent reads as `off`, as the sandbox reads it. */
  readonly confineShell?: SandboxShellConfinementMode;
}): SurfaceSandboxRestrictions {
  return {
    commandDenylist: [...(input.requireApprovalFor ?? [])],
    forbiddenPaths: [],
    inheritEnv: input.inheritEnv,
    confineShell: input.confineShell ?? "off"
  };
}

/**
 * The differences from the other attesting surfaces a code-worker run states are DECISIONS.
 * `maxTurns` is deliberately absent: the cap is flag-driven (`--max-turns`, release mode) and the
 * default is nobody's choice, so it keeps reporting as comparable drift rather than a decision.
 */
export const CODE_WORKER_DECLARED_DIVERGENCES: readonly SurfaceDeclaredDivergence[] =
  Object.freeze([
    {
      axis: "sandboxRestrictions",
      rationale:
        "the code worker refuses a risk-graded pattern list (git push, rm -rf, sudo, curl|sh, " +
        "wget|sh by default) rather than the TUI's named rm/sudo denylist, and managed denies " +
        "nothing. Three different answers to three different threat models, all product."
    },
    {
      axis: "approvalMode",
      rationale:
        "the code worker denies anything requiring approval; with --forge-governed only forge_tool (its forge offers no " +
        "improve_tool) and the tools its forge attaches are asked, and only at a terminal (with none they are refused). The TUI " +
        "exposes a four-way operator axis because a human is present. Different products, not drift."
    },
    {
      axis: "verifier",
      rationale:
        "the code worker's verifier is flag-driven: an executed-spec declaration whose sandbox " +
        "cannot stage an isolated attempt (reported as the unavailable stub), a model-skeptic " +
        "skeptic built from the run's own provider, or none. The TUI substitutes its own " +
        "model-skeptic verifier and a bench arm with Docker runs the real executed one."
    },
    {
      axis: "memoryMode",
      rationale:
        "the code worker's store is the worker profile's durable adapter when a profile runs, " +
        "else the unified mind's, else in-memory; the TUI carries a durable session store and a " +
        "benchmark arm must start from nothing. DIFFERENT rather than CONFIGURED."
    },
    {
      axis: "composition.controller",
      rationale:
        "the code worker's organ set is explicitly flag-driven (--minimal, --no-adversarial-" +
        "verify, organ toggles, embodiment profiles); two runs of one surface legitimately " +
        "compose different controllers. The flags, not drift, decide."
    },
    {
      axis: "composition.rsi",
      rationale:
        "the code worker mounts no RSI state in its run path, while the TUI carries live RSI " +
        "state including a promoted member agent spec."
    }
  ]);

export interface AttestCodeWorkerSurfaceInput {
  /** The canonical controller the run just built. Attested, never rebuilt. */
  readonly controller: CanonicalAgentController;
  /** The exact agent spec the run dispatches (`input.agent`). */
  readonly agent: AgentSpec;
  /** The run's own id. */
  readonly executionId: string;
  /** The provider the run bound. */
  readonly provider: ModelProvider;
  /** The exact memory store the runtime received (profile adapter, mind store, or in-memory). */
  readonly memory: MemoryStore;
  /** The exact organ wiring spread into the runtime options, for the posture observation. */
  readonly organs: Readonly<Record<string, unknown>>;
  /** The exact `adversarialVerify` branch the runtime received, for the verifier identity. */
  readonly adversarialVerify: AdversarialVerifyRuntimeOptions | undefined;
  /**
   * What the sandbox refuses. KNOWN from `codeWorkerSandboxRestrictions` when this surface built
   * the sandbox from `codeWorkerChatSandboxPolicy`; UNKNOWN with the reason when the caller
   * injected an opaque `sandboxFactory` — its policy belongs to the caller and is never guessed.
   */
  readonly sandboxRestrictions: SurfaceParityValue<SurfaceSandboxRestrictions>;
  /** The sandbox kind the run resolved (`input.sandboxKind` when a factory was injected). */
  readonly sandboxKind: string;
  /** The sandbox root. Hashed into the sandbox identity, never echoed. */
  readonly sandboxRoot: string;
  /** Whether the run shares the unified mind's learning store. */
  readonly unifiedMind: boolean;
}

/**
 * Seal one code-worker run's surface attestation against its own controller.
 *
 * Never throws by posture (`attestOmegaSurface` degrades): the attestation is composition
 * bookkeeping and must not decide whether the worker runs. `maxTurns` is read off the controller
 * receipt, so the record cannot disagree with the runtime even when the run is unbounded.
 */
export function attestCodeWorkerSurface(
  input: AttestCodeWorkerSurfaceInput
): AttestedOmegaSurface {
  const declaration: OmegaSurfaceDeclaration = {
    surfaceId: CODE_WORKER_SURFACE_DESCRIPTOR.id,
    // Terminal tools only (`registerTerminalTools` mounts no `browser*` tool), so the
    // origin-policy question does not arise — the TUI's `no-browser` convention.
    browserOriginPolicy: knownSurfaceFact({ kind: "no-browser" as const }),
    sandboxRestrictions: input.sandboxRestrictions,
    organPosture: knownSurfaceFact(
      surfaceOrganPostureFromWiring({
        organs: input.organs,
        decidedBy:
          "runCodeWorkerChatRuntime (cli/src/code-worker-chat-runtime.ts): the run's organ set " +
          "is exactly what its flags and profile wired"
      }).posture
    ),
    verifier: knownSurfaceFact(codeWorkerVerifierIdentity(input.adversarialVerify)),
    maxTurns: knownSurfaceFact(input.controller.receipt.identity.scheduling.turns.maxTurns),
    // Terminal tools mount no delegate_to_society, and nothing outside the controller orchestrates
    // a society for this run. `off` is a statement of fact.
    societyMode: knownSurfaceFact("off" as const),
    declaredDivergences: CODE_WORKER_DECLARED_DIVERGENCES
  };

  return attestOmegaSurface({
    declaration,
    composition: {
      controller: input.controller,
      agent: input.agent,
      mountedToolNames: input.agent.tools ?? [],
      executionId: input.executionId,
      surface: {
        surfaceName: CODE_WORKER_SURFACE_DESCRIPTOR.id,
        presentationMode: CODE_WORKER_SURFACE_DESCRIPTOR.presentationMode,
        transportMode: CODE_WORKER_SURFACE_DESCRIPTOR.transportMode
      },
      modelRoute: { providerId: input.provider.id } as JsonValue,
      memoryContext: {
        mode: input.memory.constructor.name,
        durability: "none",
        unifiedMind: input.unifiedMind
      } as JsonValue,
      societyDeclaration: { mechanism: "none" } as JsonValue,
      sandboxIdentity: {
        kind: input.sandboxKind,
        sandboxRoot: input.sandboxRoot
      } as JsonValue,
      rsi: {
        enabled: false,
        state: { mode: "not-mounted-on-code-worker" }
      }
    }
  });
}
