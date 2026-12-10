// The TUI's surface binding — one concern: state, for ONE interactive turn, everything
// `OmegaSurfaceBinding` asks a surface to supply, and hand it to `assembleSurface`.
//
// WHY: the TUI is the richest of the
// six hand-written assemblies. Before this module its composition was stated in one place
// (`omega-runtime.ts`, which builds the controller) and re-stated in another (`live-controller.ts`,
// which hand-wrote a `createCanonicalOmegaExecutionCompositionAttestation` call per turn), and the
// facts the audit found to be the ACTUAL transfer breaks — the `rm` command denylist, the anti-leak
// paths, the operator-machine browser with no origin policy, the browser approval short-circuit, the
// four-way permission posture, the forged/MCP/fixture tool inventory, the substituted verifier —
// were stated in neither.
//
// WHAT THIS IS NOT: a rewrite of the TUI. `assembleSurface` is given the controller the TUI already
// owns (`composition.controller`), so it attests that controller and constructs nothing. The sandbox
// factory, approval handler, memory store, providers and organ wiring are the live objects, passed
// through. Nothing about what the TUI DOES changes here; the attestation it emits is byte-identical
// to the one it emitted before (proved in `tui-surface-binding.test.ts`).
//
// STILL OUTSIDE THE BINDING, deliberately and by instruction: the up-to-four post-answer
// continuation passes (`live-controller.ts:4541,4554,4567,4586`), the browser grounding gate, and
// society routing, which self-attests `bypass:{kind:"direct-runtime"}` at
// `live-controller.ts:4132-4141`. They are DECLARED here (`society.executesInsideController`,
// `budget.providerDeadlineMs`) and moved nowhere.

import type {
  AgentSpec,
  CanonicalAgentController,
  JsonValue,
  MemoryStore,
  OmegaExecutionCompositionAttestation,
  OmegaRuntime,
  ToolDefinition,
  TraceSink
} from "@omega/core";
import {
  OMEGA_SURFACE_BINDING_PROTOCOL,
  assembleSurface,
  surfaceOrganPostureFromWiring,
  type AssembledSurface,
  type OmegaSurfaceBinding,
  type SurfaceDeclaredDivergence,
  type SurfaceLifecycleSink,
  type SurfaceParityAttestation,
  type SurfaceSandboxRestrictions,
  type SurfaceSocietyMode
} from "@omega/agent-harness/agent";

import { toolNameLooksBrowser } from "../approval-gate.js";
import { surfaceBrowserOriginPolicy, type ChatBrowserOriginPolicy } from "../browser-origin-policy.js";
import type { ChatSurfaceComposition } from "../omega-runtime.js";
import type { ChatBrowserAutonomy, ChatPermissionMode } from "../operator-state.js";

/** `live-controller.ts:816-820` — the surface identity the TUI already attests under. */
export const TUI_SURFACE_DESCRIPTOR = Object.freeze({
  id: "local-tui",
  presentationMode: "ink-tui/v1",
  transportMode: "local-controller/v1"
} as const);

const DELEGATE_SOCIETY_TOOL_NAME = "delegate_to_society";
const MEMORY_RECALL_TOOL_NAMES: readonly string[] = ["remember", "recall", "forget"];

export interface TuiSurfaceTurnInput {
  /** `${sessionId}:${ownerId}:${sequence}` — the same id the TUI already stamps per dispatch. */
  readonly executionId: string;
  /** The controller the TUI owns ACROSS turns. Rebuilding it would reset stateful organs. */
  readonly controller: CanonicalAgentController;
  /** The live runtime behind that controller, read for the mounted tool definitions only. */
  readonly runtime: OmegaRuntime;
  /** What `createChatOmegaRuntime` decided while building the controller. */
  readonly composition: ChatSurfaceComposition;
  /** The EXACT spec handed to `controller.run` for this dispatch. */
  readonly agentSpec: AgentSpec;
  /** The durable chat store behind the provenance-stamping proxy (`live-controller.ts:2694-2695`). */
  readonly memoryStore: MemoryStore;
  /** `operatorState.permissionMode` — audit §C N3's four-way axis, live per turn. */
  readonly permissionMode: ChatPermissionMode;
  readonly browserAutonomy: ChatBrowserAutonomy;
  /**
   * The origin policy the session's browser tools were built with (`ChatToolRuntime.browserOriginPolicy`). Required:
   * an omission is a type error, never `unrestricted`.
   */
  readonly browserOriginPolicy: ChatBrowserOriginPolicy;
  /**
   * What the TUI's sandbox actually refuses. Audit §B1: `rm` is denied here and permitted in
   * managed/chat, and this reaches NEITHER attestation today.
   */
  readonly sandboxRestrictions: SurfaceSandboxRestrictions;
  /**
   * Why this inventory may not reproduce on another machine. Empty ⇒ the surface claims
   * `deterministic`, which the binding validator then holds it to.
   */
  readonly toolInventorySources: readonly string[];
  /** `true` when the Docker benchmark-isolation sandbox is the one mounted. */
  readonly hardIsolationProven: boolean;
  /** `true` when this turn routes through society/elastic orchestration OUTSIDE the controller. */
  readonly societyRoutingActive: boolean;
  readonly modelRoute: JsonValue;
  readonly memoryContext: JsonValue;
  readonly societyDeclaration: JsonValue;
  readonly sandboxIdentity: JsonValue;
  readonly rsi: { readonly enabled: boolean; readonly state: JsonValue };
  /** The TUI's 300 s provider deadline; absent in exact-release mode, which imposes none. */
  readonly providerDeadlineMs?: number;
  readonly toolTimeoutMs?: number;
  readonly trace?: TraceSink;
  readonly lifecycle?: SurfaceLifecycleSink;
}

/**
 * Build the binding for one interactive turn.
 *
 * Every value is either the live object the TUI already holds or a fact `createChatOmegaRuntime`
 * decided. Nothing is read back off `controller.receipt`, so `assertControllerMatchesBinding` inside
 * `assembleSurface` remains a real cross-check on ten composition fields.
 */
export function createTuiSurfaceBinding(input: TuiSurfaceTurnInput): OmegaSurfaceBinding {
  const inventory = mountedToolDefinitions(input.runtime, input.agentSpec.tools ?? []);
  const composition = input.composition;
  const browserMounted = inventory.some((tool) => toolNameLooksBrowser(tool.name));
  const delegateMounted = inventory.some((tool) => tool.name === DELEGATE_SOCIETY_TOOL_NAME);
  const memoryPolicyActive = input.agentSpec.memory?.enabled === true;

  return {
    protocol: OMEGA_SURFACE_BINDING_PROTOCOL,
    executionId: input.executionId,
    surface: {
      ...TUI_SURFACE_DESCRIPTOR,
      agentId: input.agentSpec.id,
      agentName: input.agentSpec.name
    },
    composition: {
      runtime: composition.runtime,
      organProfileId: composition.organProfileId,
      // READ off the wiring `createChatOmegaRuntime` handed back, not re-derived from the flags.
      // Re-deriving would let the reported posture disagree with the organs that actually ran — the
      // exact class of bug that made `OMEGA_AGENT_LOOP_ORGANS` a knob nobody could trace.
      organPosture: surfaceOrganPostureFromWiring({
        organs: composition.organs as Readonly<Record<string, unknown>>,
        decidedBy: "createChatOmegaRuntime (cli/src/chat/omega-runtime.ts)"
      }),
      organs: composition.organs,
      // The one controller the TUI builds at startup and re-attests per turn.
      controller: input.controller,
      resolvedRuntimeSource: composition.resolvedRuntimeSource,
      ...(composition.resolvedRuntimeOrganConfigs !== undefined
        ? { resolvedRuntimeOrganConfigs: composition.resolvedRuntimeOrganConfigs }
        : {}),
      rsi: input.rsi,
      ...(input.trace !== undefined ? { trace: input.trace } : {}),
      ...(composition.verifierSubstitution !== undefined
        ? { verifierSubstitution: composition.verifierSubstitution }
        : {})
    },
    prompt: {
      instructions: input.agentSpec.instructions,
      segments: [
        {
          id: "chat-agent-instructions",
          chars: input.agentSpec.instructions.length,
          // Rebuilt whenever the model, the project instructions, the tool set or an RSI promotion
          // changes (`live-controller.ts:3113,3223,3259,3487,4731`).
          dispatchVarying: true
        }
      ],
      // ALWAYS true, and never a claim that alpha's completion discipline is present: the TUI hands
      // `agentSpec.instructions` to the controller verbatim, so nothing may be appended at assembly.
      // Under `--lean` the surface deliberately applies NO completion instructions
      // (`omega-runtime.ts:504-506`), which this two-state field cannot distinguish from "applied".
      completionInstructionsApplied: true
    },
    tools: {
      inventory,
      reproducibility: input.toolInventorySources.length > 0 ? "host-state-dependent" : "deterministic",
      hostStateSources: input.toolInventorySources
    },
    browser: browserMounted
      ? {
          // The policy `discoverPlatformAgentTools` received from the same config
          // (`browserPolicyOptions`). With none set no policy object is built and every URL passes: that is
          // `unrestricted`, the OPPOSITE of managed's `Object.freeze([])`, and the two must never collapse to
          // one label.
          originPolicy: {
            known: true,
            value: surfaceBrowserOriginPolicy(input.browserOriginPolicy)
          },
          session: "operator-machine",
          egressEnforcement: "none",
          approvalShortCircuit: browserApprovalShortCircuits(input)
        }
      : {
          originPolicy: { known: true, value: { kind: "no-browser" } },
          session: "none",
          egressEnforcement: "none",
          approvalShortCircuit: false
        },
    sandbox: {
      // Verbatim: the exact governed factory the runtime holds. Never wrapped or substituted here.
      factory: input.runtime.sandboxFactory,
      kind: composition.sandboxKind,
      identityFacts: input.sandboxIdentity,
      restrictions: input.sandboxRestrictions,
      ...(input.runtime.executedVerifierSandboxFactory !== undefined
        ? { isolatedVerifierFactory: input.runtime.executedVerifierSandboxFactory }
        : {}),
      // NOT keyed on factory presence in general (audit §D rejects that). The only verifier factory
      // the TUI ever supplies constructs a `BenchmarkIsolationSandbox` (`tool-runtime.ts:1329-1335`),
      // which defines `beginExecutedVerificationAttempt` (`tool-runtime.ts:1061`) — the exact
      // predicate `core/src/runtime.ts:1203` evaluates before installing the accepting stub.
      isolatedVerifierAttemptSupported: input.runtime.executedVerifierSandboxFactory !== undefined,
      // The TUI runs on the operator's own machine and compensates with the denylist above. The
      // benchmark-isolation container's ephemerality was not confirmed at runtime, so it is recorded
      // as unconfirmed rather than assumed.
      ephemerality: input.hardIsolationProven ? "unverified" : "persistent",
      disposeAfterRun: input.runtime.disposeSandboxAfterRun
    },
    approval: {
      mode: composition.approvalMode,
      riskThreshold: composition.riskThreshold,
      // The NAMED posture `mode` cannot carry: `full-access` auto-approves everything, `plan`
      // hard-blocks write/delete/exec, `auto-edit` auto-approves in-workspace edits, `default` asks
      // (`approval-gate.ts:120-131`). "TUI always vs managed never" is only the `default` posture.
      posture: input.permissionMode,
      transport: "interactive-terminal",
      ...(input.runtime.approveTool !== undefined
        ? { approveTool: input.runtime.approveTool }
        : {}),
      toolApprovalModes: declaredToolApprovalModes(inventory),
      policyMode: composition.policyMode
    },
    model: {
      providers: [input.runtime.providers.get(input.agentSpec.model)],
      agentModel: input.agentSpec.model,
      route: input.modelRoute,
      // `live-controller.ts:4354-4375` — the TUI can rebind the vendor mid-turn; managed cannot.
      midTurnFailover: true
    },
    budget: {
      maxTurns: composition.maxTurns,
      toolConcurrency: composition.toolConcurrency,
      budgetMode: composition.budgetMode,
      ...(composition.unboundedTurns ? { unboundedTurns: true } : {}),
      ...(input.providerDeadlineMs !== undefined
        ? { providerDeadlineMs: input.providerDeadlineMs }
        : {}),
      ...(input.toolTimeoutMs !== undefined ? { toolTimeoutMs: input.toolTimeoutMs } : {})
    },
    memory: {
      // A durable `FileMemoryStore` behind the provenance-stamping proxy — managed passes no runtime
      // memory at all, which is why audit §5.4 calls this DIFFERENT rather than CONFIGURED.
      store: input.memoryStore,
      mode: composition.memoryMode,
      durability: composition.memoryDurability,
      // The runtime's own memory policy retrieves and injects
      // (`{scopes:["session","workspace"], topK:8}`, `agent-runtime.ts:310-319`). The TUI ALSO
      // prepends recalled user facts to the RUN INPUT (`live-controller.ts:4064-4082`); this
      // single-valued field cannot state both, and the run-input prefix has no slot at all.
      promptInjection: memoryPolicyActive ? "runtime-policy" : "none",
      toolLevelRecall: inventory.some((tool) => MEMORY_RECALL_TOOL_NAMES.includes(tool.name)),
      contextFacts: input.memoryContext
    },
    society: {
      mode: resolveSocietyMode(delegateMounted, input.societyRoutingActive),
      // `false` records the TUI's OWN attestation that society routing executes provider/member
      // runtimes outside the canonical controller (`live-controller.ts:4132-4141`).
      executesInsideController: !input.societyRoutingActive,
      declaration: input.societyDeclaration
    },
    lifecycle: input.lifecycle ?? {},
    declaredDivergences: TUI_DECLARED_DIVERGENCES
  };
}

/**
 * The differences from managed and bench this surface states are DECISIONS.
 *
 * AUDIT §6 draws the line: some differences are bugs and some are products. Every entry here is on
 * the products side, and each one would be a security or evidence regression to "fix" by making the
 * surfaces the same. They stay compared, stay in every report, and stay a reason two numbers are not
 * interchangeable — declaring them only records that someone decided, so the unification gate can
 * fail on DRIFT instead of failing on everything and being switched off.
 */
export const TUI_DECLARED_DIVERGENCES: readonly SurfaceDeclaredDivergence[] = Object.freeze([
  {
    axis: "sandboxRestrictions",
    rationale:
      "the TUI runs on the operator's own non-ephemeral machine, so it denies rm/sudo/shutdown/" +
      "reboot/mkfs/dd and the paths .git/.env/.ssh/secrets/.omega. Managed runs in a disposable " +
      "workspace and denies nothing. Harmonising downward would arm rm on a developer's laptop; " +
      "harmonising upward would let a benchmark configure away a product default. MEASURED: the " +
      "same file survives here and is deleted on managed."
  },
  {
    axis: "approvalMode",
    rationale:
      "the TUI exposes a four-way operator axis (full-access/plan/auto-edit/default) because a " +
      "human is present to answer; managed has review/auto and a durable task suspend because one " +
      "is not. These are different products, not drift."
  },
  {
    axis: "browserOriginPolicy",
    rationale:
      "the TUI drives Playwright on the operator's own machine with their own cookies and no " +
      "allowedOrigins policy; managed's authored-agent default is a fail-closed empty allowlist. " +
      "The fail-closed default must not be reachable from a benchmark arm."
  },
  {
    axis: "memoryMode",
    rationale:
      "the TUI passes a durable FileMemoryStore behind a provenance proxy so a session carries " +
      "across restarts; a benchmark arm must start from nothing or the measurement is contaminated " +
      "by earlier tasks. Audit §5.4 calls this DIFFERENT rather than CONFIGURED."
  },
  {
    axis: "verifier",
    rationale:
      "the TUI substitutes a model-skeptic verifier whenever no isolated Docker workspace exists " +
      "to stage an executed-spec attempt in, and keeps the profile's fail-closed block posture. A " +
      "bench arm with real isolation runs the executed verifier. Equalising them would either " +
      "disarm the gate or refuse every interactive turn."
  },
  {
    axis: "composition.model",
    rationale:
      "the TUI wraps its provider in createChatWorkflowRuntimeProvider and can rebind the vendor " +
      "mid-turn; a benchmark arm binds one raw provider for the whole attempt so the measurement " +
      "names one model. The wrapper is what makes /login and failover work."
  },
  {
    axis: "composition.rsi",
    rationale:
      "the TUI carries live RSI state (enabled flag plus the promoted member agent spec); managed " +
      "and bench declare RSI not mounted in their hot path. A surface that can self-modify " +
      "mid-session is genuinely not the surface a benchmark measures."
  }
] as const);

export interface AssembledTuiTurnSurface {
  readonly assembled: AssembledSurface;
  /** Always sealed; see the fail-closed note on {@link assembleTuiTurnSurface}. */
  readonly executionComposition: OmegaExecutionCompositionAttestation;
  readonly surfaceParity: SurfaceParityAttestation;
}

/**
 * Assemble the turn and return the assembly plus its sealed composition attestation.
 *
 * FAIL-CLOSED, unchanged from before this module existed: `live-controller.ts` called
 * `createCanonicalOmegaExecutionCompositionAttestation` outside any try/catch, so a dispatch whose
 * composition could not be sealed failed the turn. `assembleSurface` deliberately DEGRADES instead
 * (it must never change what a surface does), so the TUI restates its own posture here rather than
 * silently gaining a run that ships without a sealed composition record.
 */
export function assembleTuiTurnSurface(input: TuiSurfaceTurnInput): AssembledTuiTurnSurface {
  const assembled = assembleSurface(createTuiSurfaceBinding(input));
  const executionComposition = assembled.executionComposition;
  if (executionComposition === undefined) {
    const promptHash = assembled.attestation.facts.promptHash;
    throw new Error(
      "The local TUI could not seal this dispatch's execution composition: " +
        (promptHash.known ? "the composition identity is unavailable" : promptHash.reason)
    );
  }
  return { assembled, executionComposition, surfaceParity: assembled.attestation };
}

/**
 * The live definitions behind the dispatch spec's tool names.
 *
 * A name with no mounted definition is refused here for the same reason
 * `execution-composition-attestation.ts:183-186` refuses it: an inventory hash over a tool that is
 * not in the registry describes an agent that cannot run.
 */
function mountedToolDefinitions(
  runtime: OmegaRuntime,
  names: readonly string[]
): readonly ToolDefinition[] {
  return names.map((name) => {
    const tool = runtime.tools.get(name);
    if (tool === undefined) {
      throw new TypeError(`tui surface binding tool '${name}' is not mounted in the live runtime`);
    }
    return tool;
  });
}

/**
 * The per-tool approval mode each mounted tool DECLARES.
 *
 * `unannotated` is stated rather than omitted: a tool that carries no approval annotation is a
 * different fact from one that declares `never`, and the audit's `{mode:"always"}` vs
 * `{mode:"never"}` fork is only visible if both are said out loud.
 */
function declaredToolApprovalModes(
  inventory: readonly ToolDefinition[]
): Readonly<Record<string, string>> {
  const modes: Record<string, string> = {};
  for (const tool of inventory) {
    modes[tool.name] = tool.annotations?.approval?.mode ?? "unannotated";
  }
  return modes;
}

/**
 * Whether ANY browser approval is short-circuited for this dispatch — a coarse boolean, and deliberately
 * still coarse after GATE-CMP-003.
 *
 * `full-access` auto-approves every tool before any annotation is read, so the browser's declared
 * approval mode is wholly inert. Outside `plan`, browser autonomy `auto` waives the prompt for the
 * browser tools that declare `readOnly: true` ONLY, and only in a trusted directory
 * (`browser-approval-posture.ts`); the six page-changing tools reach the gate. This field therefore reads
 * "some browser approvals are waived", not "all of them" — a per-tool claim belongs in the inventory's
 * `declaredToolApprovalModes`, which already states each tool's declared mode.
 */
function browserApprovalShortCircuits(input: TuiSurfaceTurnInput): boolean {
  if (input.permissionMode === "full-access") return true;
  return input.permissionMode !== "plan" && input.browserAutonomy === "auto";
}

/**
 * A mounted `delegate_to_society` proves society is reachable INSIDE the envelope, and the parity
 * projection refuses any other mode alongside it. With the tool absent, an active society/elastic
 * route is the TUI's out-of-controller orchestration, and neither is `off`.
 */
function resolveSocietyMode(
  delegateMounted: boolean,
  societyRoutingActive: boolean
): SurfaceSocietyMode {
  if (delegateMounted) return "delegate-tool";
  return societyRoutingActive ? "orchestrated" : "off";
}
