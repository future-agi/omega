// The Terminal-Bench safe-repair surface's parity attestation — one concern: state, for ONE
// credibility repair bundle, the eleven facts the parity gate compares, and seal them against the
// canonical controller the bundle just built.
//
// WHY: the safe repair runtime
// was one of the five assemblies that could not attest — it constructed `new OmegaRuntime` raw,
// with no canonical controller at all. The fix is the managed executor's pattern: the runtime
// options move VERBATIM into `createCanonicalAgentController` (which constructs the same runtime
// and derives the resolved-runtime manifest itself), and the attestation comes from
// `@omega/core`'s `attestOmegaSurface` with a DECLARATION of the facts the composition identity
// cannot express.
//
// WHY THE AGENT IS A PARAMETER: the bundle is assembled before the repair plan's agent exists —
// `createTerminalBenchSafeRepairRuntime` knows the runtime and the sandbox, and `benchRepair`
// (cli/src/index.ts) brings the agent. The composition attestation needs the EXACT spec handed to
// `controller.run`, so sealing happens here but at the caller's moment, with the caller's agent.
// The bundle carries `controller` and this one function; nothing else about the bundle changes.
//
// WHAT THIS IS NOT: not a levelling device. A credibility repair arm runs LEAN (no organs, no
// verifier, no approval handler, fresh in-memory store) under a task-specific anti-leak policy
// that forbids the solution path. All stated, none harmonised.

import {
  attestOmegaSurface,
  knownSurfaceFact,
  surfaceOrganPostureFromWiring,
  type AgentSpec,
  type AttestedOmegaSurface,
  type CanonicalAgentController,
  type JsonValue,
  type ModelProvider,
  type OmegaSurfaceDeclaration,
  type SurfaceDeclaredDivergence,
  type SurfaceVerifierIdentity
} from "@omega/core";

/** The surface identity one safe-repair bundle attests under. */
export const TERMINAL_BENCH_SURFACE_DESCRIPTOR = Object.freeze({
  id: "terminal-bench-safe-repair",
  presentationMode: "cli-non-interactive/v1",
  transportMode: "local-controller/v1"
} as const);

/** Names the state a repair arm always runs: no adversarial verifier of any kind is wired. */
export const TERMINAL_BENCH_NO_VERIFIER_IMPLEMENTATION_ID =
  "omega-terminal-bench-safe-repair-no-adversarial-verifier/v1" as const;

/**
 * The differences from the other attesting surfaces a repair arm states are DECISIONS. `maxTurns`
 * is deliberately absent: the cap is the caller's explicit option (`--max-turns`, default 8), so
 * it is compared rather than declared.
 */
export const TERMINAL_BENCH_DECLARED_DIVERGENCES: readonly SurfaceDeclaredDivergence[] =
  Object.freeze([
    {
      axis: "sandboxRestrictions",
      rationale:
        "a credibility repair arm forbids the task's solution path outright and holds the " +
        "grading harness read-only (anti-leak), while the TUI denies named destructive commands " +
        "and managed denies nothing. Each surface refuses what ITS threat model requires."
    },
    {
      axis: "approvalMode",
      rationale:
        "the repair arm wires no approval handler, so anything requiring approval is denied: a " +
        "benchmark credibility run must never pause for a human who is not there. The TUI's " +
        "four-way operator axis exists because one is."
    },
    {
      axis: "verifier",
      rationale:
        "the repair arm wires no adversarial verifier at all: grading is the pristine harness's " +
        "own test run, not a model's skepticism. The TUI substitutes a model-skeptic verifier " +
        "and a Docker bench arm runs the executed-spec one."
    },
    {
      axis: "organPosture",
      rationale:
        "the repair arm runs lean by construction — cognition organs would make one task's " +
        "measurement incomparable to the next. The TUI and managed build the flagship stack " +
        "because they are products, not measurement arms."
    },
    {
      axis: "memoryMode",
      rationale:
        "the repair arm starts every run from a fresh in-memory store: a benchmark arm must " +
        "start from nothing or the measurement is contaminated by earlier tasks. The TUI's " +
        "durable session store is a product feature, not a measurement."
    },
    {
      axis: "composition.controller",
      rationale:
        "the repair controller is deliberately minimal — no organs, no approval handler, a " +
        "bounded turn cap — while the TUI's carries the flagship organ stack and an interactive " +
        "approver. A credibility arm is a different product."
    },
    {
      axis: "composition.rsi",
      rationale:
        "the repair arm mounts no RSI state, while the TUI carries live RSI state including a " +
        "promoted member agent spec."
    }
  ]);

export interface AttestTerminalBenchSurfaceInput {
  /** The canonical controller the bundle just built. Attested, never rebuilt. */
  readonly controller: CanonicalAgentController;
  /** The exact agent spec the repair loop dispatches (`plan.agent`). */
  readonly agent: AgentSpec;
  /** The repair run's own id. */
  readonly executionId: string;
  /** The provider the bundle bound. */
  readonly provider: ModelProvider;
  /** The task's anti-leak forbidden paths (the solution path), stated verbatim. */
  readonly forbiddenPaths: readonly string[];
  /** The sandbox root (the task dir). Hashed into the sandbox identity, never echoed. */
  readonly sandboxRoot: string;
  /** The task id, for the sandbox identity. */
  readonly taskId: string;
}

/**
 * Seal one repair run's surface attestation against the bundle's controller.
 *
 * Never throws by posture (`attestOmegaSurface` degrades): the attestation is composition
 * bookkeeping and must not decide whether the repair runs. `maxTurns` is read off the controller
 * receipt, so the record cannot disagree with the runtime.
 */
export function attestTerminalBenchSurface(
  input: AttestTerminalBenchSurfaceInput
): AttestedOmegaSurface {
  const declaration: OmegaSurfaceDeclaration = {
    surfaceId: TERMINAL_BENCH_SURFACE_DESCRIPTOR.id,
    // Terminal tools only (`registerTerminalTools` mounts no `browser*` tool).
    browserOriginPolicy: knownSurfaceFact({ kind: "no-browser" as const }),
    // The exact refusals of `terminalBenchSandboxAntiLeakPolicy`, whose enforcement sandbox the
    // bundle holds: the solution path is forbidden; no command is denied by name; the harness
    // read-only set has no slot in this shape and is not paraphrased into one. `inheritEnv` is the
    // LocalSandbox default (`sandbox.ts:358` — the policy never sets it, so the host env passes).
    sandboxRestrictions: knownSurfaceFact({
      commandDenylist: [],
      forbiddenPaths: [...input.forbiddenPaths],
      inheritEnv: true,
      confineShell: "off" as const
    }),
    // No organ wiring of any kind reaches this runtime — `lean` is read off the empty wiring.
    organPosture: knownSurfaceFact(
      surfaceOrganPostureFromWiring({
        organs: undefined,
        decidedBy:
          "createTerminalBenchSafeRepairRuntime (bench/src/terminal-bench.ts): a credibility " +
          "repair arm wires no organs"
      }).posture
    ),
    verifier: knownSurfaceFact<SurfaceVerifierIdentity>({
      mode: "none",
      isolationUnavailable: "not-applicable",
      implementationId: TERMINAL_BENCH_NO_VERIFIER_IMPLEMENTATION_ID
    }),
    maxTurns: knownSurfaceFact(input.controller.receipt.identity.scheduling.turns.maxTurns),
    // Terminal tools mount no delegate_to_society, and the repair loop drives one agent per
    // phase — no orchestration. `off` is a statement of fact.
    societyMode: knownSurfaceFact("off" as const),
    declaredDivergences: TERMINAL_BENCH_DECLARED_DIVERGENCES
  };

  return attestOmegaSurface({
    declaration,
    composition: {
      controller: input.controller,
      agent: input.agent,
      mountedToolNames: input.agent.tools ?? [],
      executionId: input.executionId,
      surface: {
        surfaceName: TERMINAL_BENCH_SURFACE_DESCRIPTOR.id,
        presentationMode: TERMINAL_BENCH_SURFACE_DESCRIPTOR.presentationMode,
        transportMode: TERMINAL_BENCH_SURFACE_DESCRIPTOR.transportMode
      },
      modelRoute: { providerId: input.provider.id } as JsonValue,
      memoryContext: {
        mode: "in-memory",
        durability: "none",
        freshPerRun: true
      } as JsonValue,
      societyDeclaration: { mechanism: "none" } as JsonValue,
      sandboxIdentity: {
        kind: "local",
        taskId: input.taskId,
        sandboxRoot: input.sandboxRoot
      } as JsonValue,
      rsi: {
        enabled: false,
        state: { mode: "not-mounted-on-terminal-bench" }
      }
    }
  });
}
