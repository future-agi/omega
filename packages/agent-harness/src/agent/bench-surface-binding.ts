// The bench surface's binding — one concern: state, as an `OmegaSurfaceBinding`, everything ONE
// `createHarnessAgent` attempt supplies.
//
// WHY (the surface audit's work-estimate row "bench"):
// the benchmark path assembled its own `createOmega` app by hand and then, as a SECOND and separate
// act, observed a composition record. Invariant 1 says a surface must not be assemblable without
// becoming measurable; two acts is exactly how a surface forgets the second one. Supplying a binding
// instead makes the assembly and the record one act (`bench-attempt-composition.ts`).
//
// BEHAVIOUR-PRESERVING, NOT BEHAVIOUR-IMPROVING. Every value below is transcribed from what
// `create-harness-agent.ts` already passed to `createOmega`, including three things a tidier
// assembly would have "fixed":
//   - the `EchoModelProvider` that `normalizeProviders` (core/src/framework.ts:3238) seeds into every
//     app registry, kept so the live provider registry is the same map it is today;
//   - tool-input validation left ON, because `normalizeTools` (framework.ts:3252) defaults it on
//     while a bare `new ToolRegistry({})` leaves it off;
//   - `budgetMode` derived exactly as `OmegaApp` derives it (framework.ts:869-873).
//
// WHAT DOES NOT FIT is not bent to fit: `benchSurfaceBindingGaps` (bench-attempt-composition.ts)
// names each unexpressible fact and that attempt then composes the pre-migration way. A migration
// that silently dropped a pre-action authorizer, a syscall ledger or a durable learning store would
// be a security and evidence regression, not a convergence.

import {
  EchoModelProvider,
  OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID,
  OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE,
  type AgentSpec,
  type JsonValue,
  type LearningStore,
  type MemoryStore,
  type ModelProvider,
  type OmegaSpendBudgetPolicy,
  type RuntimeMiddleware,
  type SandboxFactory,
  type SkillRegistry,
  type ToolDefinition,
  type TraceSink
} from "@omega/core";

import { BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE } from "./bench-surface-attestation.js";
import type { GovernanceWiring } from "./governance.js";
import type { OrganWiring } from "./organs.js";
import type { HarnessProfile } from "./profiles.js";
import type {
  HarnessExecutedVerificationIdentity,
  HarnessRuntimeComposition
} from "./runtime-composition.js";
import {
  OMEGA_SURFACE_BINDING_PROTOCOL,
  type OmegaSurfaceBinding,
  type SurfaceSocietyBinding
} from "./surface-binding.js";
import {
  resolveSurfaceOrganPosture,
  type SurfaceOrganPostureResolution
} from "./surface-organ-posture.js";
import type {
  SurfaceBrowserOriginPolicy,
  SurfaceDeclaredDivergence,
  SurfaceParityValue,
  SurfaceSandboxRestrictions
} from "./surface-parity-attestation.js";

/**
 * What the harness's own sandbox refuses.
 *
 * `buildHarnessToolkit` composes a local sandbox with no anti-leak policy, no command approval and no
 * shell confinement, and with `inheritEnv: true`, so a command inherits the host environment. An EMPTY
 * denylist is a stated fact, not an omitted field — and it compares UNEQUAL to the TUI's six denied
 * commands, which is exactly the point of comparing it. The effective temp-directory mode is recorded
 * separately in `sandboxIdentity`, because this restriction set describes refusal and environment
 * inheritance rather than lifecycle. A host-injected sandbox never reaches here
 * (`benchSurfaceBindingGaps` refuses the binding first).
 */
export const BENCH_SANDBOX_RESTRICTIONS: SurfaceSandboxRestrictions = Object.freeze({
  commandDenylist: Object.freeze([]),
  forbiddenPaths: Object.freeze([]),
  inheritEnv: true,
  confineShell: "off"
} as const);

/**
 * The bench arm's component posture.
 *
 * The benchmark path is non-interactive by nature, so it does NOT inherit the TUI's
 * `isTty && !json` rule — that rule is what made `omega chat --json` measure a different agent than
 * the product ships. Bench's default is the profile's own declaration: organs are built exactly when
 * the profile wired any, and an operator can still override with `--organs`/`OMEGA_AGENT_LOOP_ORGANS`.
 */
export function benchOrganPosture(
  organs: OrganWiring,
  env?: Readonly<Record<string, string | undefined>>
): SurfaceOrganPostureResolution {
  const wired = Object.keys(organs).length > 0;
  return resolveSurfaceOrganPosture({
    ...(env !== undefined ? { env } : {}),
    surfaceDefault: wired ? "flagship" : "lean",
    surfaceDefaultReason:
      "the benchmark arm builds exactly the organs its harness profile declares; unlike the TUI it " +
      `has no TTY rule, so the posture follows the profile (${wired ? "organs wired" : "no organs wired"}).`
  });
}

/** The tool whose presence alone proves society is reachable inside the agent envelope. */
const DELEGATE_SOCIETY_TOOL_NAME = "delegate_to_society";

/** Recall tools mounted at the TOOL layer, which `memory.store` does not answer for. */
const RECALL_TOOL_NAMES = Object.freeze(["remember", "recall", "forget"]);

export interface BenchSurfaceBindingInput {
  readonly executionId: string;
  readonly profile: HarnessProfile;
  readonly composition: HarnessRuntimeComposition;
  /** The verifier identity of THIS attempt, after the isolated-verifier preflight. */
  readonly executedVerification: HarnessExecutedVerificationIdentity;
  /** The exact spec the attempt dispatches. Its `instructions`/`model` are the binding's. */
  readonly agentSpec: AgentSpec;
  /** Instructions BEFORE `composeInstructions` folded the profile's completion contract in. */
  readonly baseInstructions: string;
  /** The mounted definitions, in the order `buildHarnessToolkit` produced them. */
  readonly tools: readonly ToolDefinition[];
  readonly organs: OrganWiring;
  readonly governance: GovernanceWiring;
  readonly provider: ModelProvider;
  /** Request preparation shared by the bound and direct controller assembly paths. */
  readonly middleware?: readonly RuntimeMiddleware[];
  readonly sandboxFactory: SandboxFactory;
  readonly hostSuppliedSandboxFactory: boolean;
  /** Task-local hooks and lifetime require the direct assembly path. */
  readonly taskMiddleware?: readonly RuntimeMiddleware[];
  readonly taskOwnsSandboxLifetime?: boolean;
  readonly isolatedVerifierFactory?: SandboxFactory;
  readonly isolatedVerifierAttemptSupported: boolean;
  /** `task.maxTurns ?? profile.maxTurns` — the cap the loop is actually given. */
  readonly maxTurns: number;
  readonly trace?: TraceSink;
  readonly modelRoute: JsonValue;
  readonly memoryContext: JsonValue;
  readonly societyDeclaration: JsonValue;
  readonly sandboxIdentity: JsonValue;
  readonly browserOriginPolicy: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
  /** Differences from the other surfaces this arm states are decisions rather than drift. */
  readonly declaredDivergences?: readonly SurfaceDeclaredDivergence[];
  /** Process env, read only for an explicit `OMEGA_AGENT_LOOP_ORGANS` override. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The durable unified mind's stores, present only when the profile declares a `persistDir`. */
  readonly memoryStore?: MemoryStore;
  readonly learning?: LearningStore;
  /** Host-loaded local skills registry, present only when `CreateHarnessAgentOptions.skills` was configured. */
  readonly skills?: SkillRegistry;
}

/**
 * The binding for one benchmark attempt.
 *
 * Callers must check {@link benchSurfaceBindingGaps} first: this function assumes every fact it
 * states is one the harness can establish.
 */
export function createBenchSurfaceBinding(input: BenchSurfaceBindingInput): OmegaSurfaceBinding {
  const mountedToolNames = input.agentSpec.tools ?? [];
  const delegateMounted = mountedToolNames.includes(DELEGATE_SOCIETY_TOOL_NAME);
  const spend = input.governance.spendBudget;
  return {
    protocol: OMEGA_SURFACE_BINDING_PROTOCOL,
    executionId: input.executionId,
    surface: {
      id: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.surfaceName,
      presentationMode: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.presentationMode,
      transportMode: BENCH_HARNESS_EXECUTION_COMPOSITION_SURFACE.transportMode,
      agentId: input.agentSpec.id,
      agentName: input.agentSpec.name
    },
    composition: {
      runtime: input.composition,
      // create-harness-agent passes no `controller` block to createOmega, so core's defaults apply
      // (framework.ts:867-874) and core DERIVES the resolved-runtime manifest itself. Forcing a
      // composition-built manifest here would change the bench controller's fingerprint — a
      // migration altering the very thing it measures.
      organProfileId: OMEGA_CANONICAL_AGENT_CONTROLLER_DEFAULT_ORGAN_PROFILE_ID,
      organPosture: benchOrganPosture(input.organs, input.env),
      organs: input.organs,
      ...(input.middleware !== undefined ? { middleware: input.middleware } : {}),
      resolvedRuntimeSource: "runtime-default",
      rsi: {
        // OrganWiring carries no RSI organ and the harness passes none: an observation of an absent
        // binding, not a policy choice.
        enabled: false,
        state: { mode: "not-mounted-in-agent-harness-composition" }
      },
      ...(input.trace !== undefined ? { trace: input.trace } : {})
    },
    prompt: {
      instructions: input.agentSpec.instructions,
      segments: [
        {
          id: "harness-agent-instructions",
          chars: input.baseInstructions.length,
          dispatchVarying: false
        },
        ...(input.profile.completionInstructions !== undefined
          ? [
              {
                id: "profile-completion-instructions",
                chars: input.profile.completionInstructions.length,
                dispatchVarying: false
              }
            ]
          : [])
      ],
      // `createHarnessAgent` folds them in once at construction (create-harness-agent.ts:166), so
      // assembleSurface must not append them a second time.
      completionInstructionsApplied: true
    },
    tools: {
      inventory: input.tools,
      // `buildHarnessToolkit` is a pure function of the profile plus the definitions the CALLER
      // hands in; unlike the TUI it reads no persisted forged tools, no user MCP config and no
      // fixture set from the host (audit §1 Toolkit row). Given the same binding inputs the same
      // inventory is produced on any machine.
      reproducibility: "deterministic",
      hostStateSources: [],
      // `normalizeTools` defaults validation ON (framework.ts:3252); a bare ToolRegistry leaves it
      // off, which would change what a malformed model argument does.
      validateInput: true
    },
    browser: {
      originPolicy: input.browserOriginPolicy,
      // `buildHarnessToolkit` composes no browser and `createHarnessAgent` opens no browser session
      // of its own. When a host injects tools the ORIGIN POLICY is reported unknown (the harness
      // holds definitions and cannot read a provider's allowedOrigins) while this stays a statement
      // about the session THIS surface runs, which is none.
      session: "none",
      egressEnforcement: "none",
      approvalShortCircuit: false
    },
    sandbox: {
      factory: input.sandboxFactory,
      // What `resolveRuntimeManifest` derives for any runtime with a sandbox factory
      // (canonical-agent-controller.ts:226).
      kind: "runtime-sandbox-factory",
      identityFacts: input.sandboxIdentity,
      restrictions: BENCH_SANDBOX_RESTRICTIONS,
      ...(input.isolatedVerifierFactory !== undefined
        ? { isolatedVerifierFactory: input.isolatedVerifierFactory }
        : {}),
      isolatedVerifierAttemptSupported: input.isolatedVerifierAttemptSupported,
      // Fresh per task and disposed after the run, so the workspace cannot carry state into the
      // next attempt (create-harness-agent.ts module header, anti-leak).
      ephemerality: "ephemeral",
      disposeAfterRun: true
    },
    approval: {
      // `buildGovernance` ALWAYS returns a handler, so the runtime's approval posture is
      // require-approval and never the auto-deny core installs with no handler at all.
      mode: "require-approval",
      riskThreshold: "high",
      posture: input.profile.governance.approval,
      // The handler is synthetic and unattended: no human, no durable suspend, no terminal prompt.
      transport: "none",
      approveTool: input.governance.approveTool,
      toolApprovalModes: Object.fromEntries(
        input.tools.map((tool) => [tool.name, tool.annotations?.approval?.mode ?? "unannotated"])
      ),
      policyMode: policyModeOf(input.governance)
    },
    model: {
      // `normalizeProviders` seeds an EchoModelProvider into EVERY app registry before the caller's
      // providers (framework.ts:3238), and `resolveRoutedProviderId` can consult the registry by id
      // (runtime.ts:955). Dropping the seed would change the live registry, so it is declared.
      providers: [new EchoModelProvider(), input.provider],
      agentModel: input.agentSpec.model,
      route: input.modelRoute,
      midTurnFailover: false
    },
    budget: {
      maxTurns: input.maxTurns,
      toolConcurrency: input.profile.toolConcurrency,
      budgetMode:
        spend === undefined
          ? OMEGA_CANONICAL_AGENT_CONTROLLER_UNBOUNDED_BUDGET_MODE
          : spend.mode ?? "block",
      ...(spend !== undefined ? { spend: spend as OmegaSpendBudgetPolicy } : {})
    },
    memory: {
      // No runtime `memory:` is passed on this path, so core constructs its in-memory default and
      // `resolveRuntimeManifest` reports it (canonical-agent-controller.ts:222-225).
      mode: "in-memory",
      durability: "none",
      promptInjection: "none",
      toolLevelRecall: input.tools.some((tool) => RECALL_TOOL_NAMES.includes(tool.name)),
      contextFacts: input.memoryContext
    },
    society: societyBinding(input.profile, delegateMounted, input.societyDeclaration),
    ...(input.declaredDivergences !== undefined
      ? { declaredDivergences: input.declaredDivergences }
      : {}),
    // No sink: the surface's own trace sink is then forwarded UNWRAPPED by assembleSurface, which is
    // what keeps the sandbox/trace wiring byte-identical to the pre-migration app.
    lifecycle: {}
  };
}

function societyBinding(
  profile: HarnessProfile,
  delegateMounted: boolean,
  declaration: JsonValue
): SurfaceSocietyBinding {
  // The harness decomposes and drives members ITSELF through the same single-agent runner
  // (create-harness-agent.ts routes to runSocietyTask / runVerifiedSocietyTask) and mounts no
  // delegate tool of its own — that is `orchestrated`, and it executes outside the controller. A
  // host CAN inject `delegate_to_society` through extraTools, which proves `delegate-tool` on its
  // own and is what `surfaceParityAttestationFromExecutionComposition` then derives.
  return {
    mode: delegateMounted ? "delegate-tool" : profile.society === false ? "off" : "orchestrated",
    executesInsideController: delegateMounted,
    declaration
  };
}

function policyModeOf(governance: GovernanceWiring): string {
  return governance.preActionAuthorizer === undefined
    ? governance.syscallTable === undefined
      ? "none"
      : "syscall"
    : governance.syscallTable === undefined
      ? "pre-action"
      : "pre-action+syscall";
}

