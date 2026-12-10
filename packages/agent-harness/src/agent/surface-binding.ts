// The surface binding — one concern: the ONE type every Omega surface SUPPLIES, instead of the six
// hand-written options bags it assembles around today, so "one harness, different hooks" becomes a
// statement a machine can check.
//
// WHY: there is genuinely one loop
// (`OmegaRuntime` + `createCanonicalAgentController`) and NO hook contract. `OmegaRuntimeOptions`,
// `AgentLoopExecutorOptions`, `ChatOmegaRuntimeOptions`, `CreateHarnessAgentOptions` and the two
// surfaces §B4 found later (`code-worker-chat-runtime.ts`, `agent-harness/src/cli.ts`) are disjoint
// and hand-populated: adding a hook to one adds nothing to the others. The closest existing seam,
// `HarnessRuntimeComposition`, carries organs/turns/instructions and explicitly NOT tools, sandbox,
// approval, memory, prompt or browser (`omega/docs/ADOPTION.md:36-49`) — exactly the axes that move
// a score.
//
// WHY THIS PACKAGE AND NOT `@omega/core`:
//   1. `@omega/agent-harness` depends on `@omega/core` (package.json), never the reverse. The
//      binding's `composition` member IS `HarnessRuntimeComposition` and its emitted byproduct IS
//      `SurfaceParityAttestation` — both live here. Putting the type in core would invert the
//      dependency for both.
//   2. The measurement this exists to force — `surface-parity-attestation.ts`, `surface-parity-gate.ts`,
//      `bench-surface-attestation.ts` — is already here. The binding must live where the attestation
//      is constructed, or assembly and measurement drift apart again.
//   3. The hosted product already imports `@omega/agent-harness`, so a consumer needs no new dependency and no
//      `compatibility.json` re-pin: a member added here is readable there as soon as the vendored
//      clone is refreshed, rather than reading `undefined` until core is re-pinned.
//
// WHAT THIS TYPE IS NOT: a levelling device. Every member below can express an ASYMMETRY, because
// the surfaces really are asymmetric and (audit §D) unifying them in either direction is a security
// regression: the TUI's `rm` denylist and antiLeak paths compensate for a non-ephemeral machine, and
// managed's fail-closed `Object.freeze([])` browser origins are a product default a benchmark must
// not be able to configure away. Convergence here means the differences are DECLARED and compared,
// never erased.

import type {
  AgentSpec,
  CanonicalAgentController,
  CanonicalResolvedRuntimeValue,
  JsonValue,
  MemoryStore,
  ModelProvider,
  OmegaSpendBudgetPolicy,
  RunOutput,
  RuntimeMiddleware,
  SandboxFactory,
  ToolApprovalHandler,
  ToolDefinition,
  ToolRiskLevel,
  TraceSink,
  OmegaExecutionCompositionAttestation
} from "@omega/core";

import type { OrganWiring } from "./organs.js";
import type { HarnessRuntimeComposition } from "./runtime-composition.js";
import type { SurfaceOrganPostureResolution } from "./surface-organ-posture.js";
import type {
  SurfaceBrowserOriginPolicy,
  SurfaceDeclaredDivergence,
  SurfaceParityAttestation,
  SurfaceParityDescriptor,
  SurfaceParityValue,
  SurfaceSandboxRestrictions,
  SurfaceSocietyMode
} from "./surface-parity-attestation.js";

/**
 * Re-exported from its comparison home. It moved to `surface-parity-attestation.ts` when it became a
 * COMPARED fact rather than a declared-but-uncompared one; the name is kept here because every
 * migrated surface imports it from the binding.
 */
export type { SurfaceSandboxRestrictions } from "./surface-parity-attestation.js";

export const OMEGA_SURFACE_BINDING_PROTOCOL = "omega-surface-binding/v1" as const;

/* ---------------------------------------------------------------------------------------------- */
/* 1. SURFACE DESCRIPTOR                                                                            */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Who is running. `presentationMode` and `transportMode` are the ONLY two fields the parity gate is
 * allowed to waive, which is why they live here and nowhere else.
 *
 * `agentId`/`agentName` do not enter the composition identity — the attestation hashes
 * `agent.instructions` only — but they are
 * what traces, logs and operator dashboards are keyed on, so a migration must be able to carry a
 * surface's existing ids verbatim rather than renaming them into uniformity.
 */
export interface SurfaceDescriptorBinding extends SurfaceParityDescriptor {
  readonly agentId: string;
  readonly agentName: string;
}

/* ---------------------------------------------------------------------------------------------- */
/* 2. COMPOSITION                                                                                   */
/* ---------------------------------------------------------------------------------------------- */

/**
 * A verifier the surface substitutes for the one its profile declares.
 *
 * The TUI does exactly this: `cli/src/chat/omega-runtime.ts` swaps in
 * `createChatModelSkepticVerifier` whenever no `executedVerifierSandboxFactory` is present, which is
 * everything except Docker benchmark isolation. Reporting the profile's `executed_spec` for that run
 * would be a false claim.
 *
 * It may only ever WEAKEN the reported verifier: `mode` is restricted to `none`/`model-skeptic`, and
 * `isolationUnavailable` is NOT a field here at all — the fail-open/fail-closed posture stays the
 * profile's declaration, enforced by `assertDeclaredExecutedVerificationIsolationPolicy`. A surface
 * cannot substitute its way from `block` to `abstain`.
 */
export interface SurfaceVerifierSubstitution {
  readonly mode: "none" | "model-skeptic";
  readonly implementationId: string;
  /** Why the profile's verifier is not the one that runs. Recorded, never inferred. */
  readonly reason: string;
}

export interface SurfaceCompositionBinding {
  /** Organs, turn cap, completion instructions — the seam that already exists. */
  readonly runtime: HarnessRuntimeComposition;
  /** Stamped on the controller receipt. Managed uses `managed-v1`; the TUI uses alpha's. */
  readonly organProfileId: string;
  /**
   * Whether the flagship component stack was built for this dispatch, and WHO decided.
   *
   * REQUIRED, with no default, because this was the audit's worst outcome-affecting divergence and
   * it was invisible: the TUI resolved it from `isTty && !json && !--lean` inside its own runtime
   * factory, managed built components unconditionally, and no attestation carried either. MEASURED:
   * `--json` took the TUI from 8 components to 0 and its verifier from `model-skeptic` to `none`, so a
   * benchmark driving `omega chat --json` measured a different agent than the product ships.
   *
   * `assembleSurface` cross-checks the declared posture against the binding's component wiring: a binding claiming
   * `flagship` with an empty wiring, or `lean` with components mounted, describes an agent that is not
   * the one being built.
   */
  readonly organPosture: SurfaceOrganPostureResolution;
  /** Already-built component wiring. Surfaces build theirs per run (component state must not leak). */
  readonly organs?: OrganWiring;
  /** Middleware for a newly built controller; a supplied live controller owns its own middleware. */
  readonly middleware?: readonly RuntimeMiddleware[];
  /**
   * A live controller the surface OWNS ACROSS DISPATCHES.
   *
   * Required for long-lived-controller surfaces. The TUI builds one `omega.app` at startup and
   * re-attests per turn (`cli/src/chat/tui/live-controller.ts`, inside `runTurn`); rebuilding
   * it per dispatch would reset stateful components (context-manager episodes, tool-skill mastery,
   * curiosity novelty) and change what the surface does. When present, `assembleSurface` attests
   * THIS controller and constructs nothing.
   */
  readonly controller?: CanonicalAgentController;
  /**
   * Whether the controller receipt's resolved-runtime manifest is built from this composition or
   * left for core to derive.
   *
   * `runtime-default` exists because the benchmark path genuinely declares none: `createOmega` is
   * called with no `controller.resolvedRuntime`, so core derives
   * one whose component configs are all `{enabled:true}`.
   * A composition-built manifest carries per-component configs from the profile instead, so forcing one
   * would change the bench controller's fingerprint — a migration that alters the thing it measures.
   * Either way the binding's declared approval/memory/sandbox/policy facts are checked against the
   * manifest that actually ends up in the receipt.
   */
  readonly resolvedRuntimeSource: "composition" | "runtime-default";
  /**
   * Self-improvement is external to `OmegaRuntime`, so the surface supplies its own live state. The TUI's is
   * genuinely dynamic — enabled flag plus the live member agent spec;
   * managed declares `not-mounted-in-managed-agent-goal-hot-path` and the
   * harness `not-mounted-in-agent-harness-composition`.
   * Required, with no default: a default would be a guess about a live capability.
   */
  readonly rsi: { readonly enabled: boolean; readonly state: JsonValue };
  /** Forwarded verbatim; the lifecycle sink is fanned out alongside it, never in place of it. */
  readonly trace?: TraceSink;
  readonly verifierSubstitution?: SurfaceVerifierSubstitution;
  /**
   * Per-component config the surface reports in the controller's resolved-runtime manifest, replacing
   * what the profile would have declared.
   *
   * This member exists because the TUI has it and the type was wrong without it: when it substitutes
   * the model-skeptic verifier it also REWRITES the manifest's `adversarialVerify` config to
   * `{mode:"model_skeptic", maxRetries, onError}` and, under `--forge-tools`, `toolForgeEngine` to
   * `{enabled:true, source:"chat-flag"}`. Those configs
   * enter `controller.receipt.fingerprint`, hence the attestation's `controller.fingerprint` — so a
   * binding that could not carry them would produce a DIFFERENT attestation than the surface emits
   * today, which is a failed migration, not a tidier one.
   *
   * It widens nothing: core validates only that the manifest's component IDS match the active runtime
   * components, so component configs are already surface-declared.
   * Stating them here makes the declaration visible instead of buried in a call site. A key that
   * names no active component is refused.
   */
  readonly resolvedRuntimeOrganConfigs?: Readonly<Record<string, CanonicalResolvedRuntimeValue>>;
}

/* ---------------------------------------------------------------------------------------------- */
/* 3. PROMPT                                                                                        */
/* ---------------------------------------------------------------------------------------------- */

/**
 * One contribution to the effective system prompt.
 *
 * The audit found the prompt to be one of the largest transfer breaks and the hardest to see: the
 * TUI's is ~9,901 chars of capability text, managed's is `spec.instructions ?? spec.purpose` plus
 * `PROACTIVE_DELEGATION_INSTRUCTIONS` plus alpha's 4,168-char completion discipline plus recalled
 * lessons (§B7), and bench's is 315 chars. A single hash tells two
 * surfaces apart but never says why, so the segments are declared next to it.
 *
 * `dispatchVarying` marks a segment whose CONTENT changes per dispatch — managed's recalled lessons
 * and the TUI's cross-session fact prefix.
 * Two runs of one surface with different `promptHash` values are then explained rather than alarming.
 */
export interface SurfacePromptSegment {
  readonly id: string;
  readonly chars: number;
  readonly dispatchVarying: boolean;
}

export interface SurfacePromptBinding {
  /** The EXACT instruction string handed to the agent spec for this dispatch. */
  readonly instructions: string;
  readonly segments: readonly SurfacePromptSegment[];
  /**
   * `true` when the surface has ALREADY folded `composition.runtime.completionInstructions` into
   * `instructions`. `assembleSurface` appends them exactly when this is `false`, so a migrated
   * surface cannot silently gain or lose 4,168 characters of completion discipline.
   */
  readonly completionInstructionsApplied: boolean;
}

/* ---------------------------------------------------------------------------------------------- */
/* 4. TOOLS                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceToolBinding {
  /** The exact definitions mounted for this dispatch, after every narrowing the surface applies. */
  readonly inventory: readonly ToolDefinition[];
  /**
   * Whether the same binding inputs reproduce this inventory on another machine.
   *
   * The TUI's do not: it loads persisted forged tools from `<workspace>/.omega` unconditionally,
   * user-configured MCP servers and a
   * test-fixture tool set. A number measured on a
   * reproducible inventory cannot be transferred to a machine-history-dependent one, and the only
   * way for the gate to say so is for the surface to declare it.
   */
  readonly reproducibility: "deterministic" | "host-state-dependent";
  /** Non-empty exactly when `reproducibility` is `host-state-dependent`. Names the sources. */
  readonly hostStateSources: readonly string[];
  /** `ToolRegistryOptions.validateInput`. Default-off in core; declared here so it cannot drift. */
  readonly validateInput?: boolean;
}

/* ---------------------------------------------------------------------------------------------- */
/* 5. BROWSER                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceBrowserBinding {
  /**
   * `unrestricted` (`allowedOrigins: undefined` ⇒ no policy object is built at all)
   * and `allowlist` with zero origins (managed's
   * authored default `Object.freeze([])`) are OPPOSITES — open web versus
   * every navigation denied. `SurfaceBrowserOriginPolicy` keeps them apart by construction.
   */
  readonly originPolicy: SurfaceParityValue<SurfaceBrowserOriginPolicy>;
  /**
   * Whose Chromium and whose cookies. The TUI drives local Playwright on the operator's own machine,
   * so a logged-in site can return a different page than the daemon's clean session gets — a score
   * difference with no capability difference (audit §3, worked example).
   */
  readonly session: "none" | "operator-machine" | "daemon-owned";
  /** Whether anything enforces `originPolicy` before egress, or only the provider's own policy. */
  readonly egressEnforcement: "none" | "provider-policy" | "pre-egress-wrapper";
  /**
   * Whether the surface's browser posture waives the per-call prompt for some browser tools before
   * the declared approval mode applies (the TUI: `browserAutonomy: "auto"` outside plan mode, or
   * full access). Since GATE-CMP-003 the "auto" waiver covers only tools that declare
   * `readOnly: true`; page-changing tools still prompt and fail closed with nobody to ask
   * (cli `browser-approval-posture.ts`). Full access waives every call, behind its explicit flag.
   */
  readonly approvalShortCircuit: boolean;
}

/* ---------------------------------------------------------------------------------------------- */
/* 6. SANDBOX                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

/**
 * What the sandbox actually refuses.
 *
 * Audit §B1 is the sharpest un-transferable fact in the table and it is invisible in every existing
 * attestation: `chatSandboxPolicy` denies
 * `rm sudo shutdown reboot mkfs dd` and the paths `.git .env .ssh secrets .omega`, while a grep for
 * `commandDenylist|antiLeak` across managed's server packages returns zero hits. Both mount
 * `terminal_exec` and `shell` from the same `createCoreAgentToolkit`. **`rm` is denied in the TUI
 * and permitted in managed/chat**, so any task solved by `rm` inverts by surface.
 *
 * An EMPTY denylist is a declared fact here, not an absent field: "this surface denies nothing" must
 * be sayable, and must compare unequal to "this surface denies six commands".
 *
 * NAMED GAP, NOW CLOSED: this reached no attestation when the binding was introduced. It is now the
 * compared fact `sandboxRestrictions` (`surface-parity-attestation.ts`), added as its OWN fact rather
 * than folded into `sandbox.identityHash` — folding would have changed every archived attestation's
 * sandbox hash to fix a fact that was never in one. `sandboxClass` still compares
 * `runtime-sandbox-factory` on both sides; `sandboxRestrictions` is what tells the two apart.
 */
export interface SurfaceSandboxBinding {
  /** Passed through VERBATIM. `assembleSurface` never wraps, substitutes or relaxes it. */
  readonly factory: SandboxFactory;
  /** `resolvedRuntime.sandbox.kind` as the surface declares it. */
  readonly kind: string;
  /**
   * structured sandbox identity, forwarded VERBATIM into the composition attestation's
   * `sandboxIdentity`. Verbatim and not composed here, because a composed value would change the
   * `sandbox.identityHash` of every surface that migrates — the one thing this must not do.
   */
  readonly identityFacts: JsonValue;
  readonly restrictions: SurfaceSandboxRestrictions;
  readonly isolatedVerifierFactory?: SandboxFactory;
  /**
   * Whether the verifier sandbox can stage a disposable isolated attempt.
   *
   * Audit §D rejects keying the verifier identity on the PRESENCE of a verifier factory: managed
   * already passes one whose sandbox has no `beginExecutedVerificationAttempt`,
   * so presence would report a real verifier while `core/src/runtime.ts` installs the
   * always-accepting stub — a visible abstain converted into an invisible one. This is the predicate
   * `runtime.ts` actually evaluates, declared by the surface that owns the sandbox.
   */
  readonly isolatedVerifierAttemptSupported: boolean;
  /**
   * Managed justifies `autonomy:"auto"` on the premise that its sandbox is ISOLATED and EPHEMERAL;
   * the audit could not confirm that at runtime
   * (the managed sandbox policy may resolve `source:"legacy"` on the daemon's own
   * filesystem). `unverified` exists so that premise is recorded as unconfirmed rather than assumed.
   */
  readonly ephemerality: "ephemeral" | "persistent" | "unverified";
  /**
   * `OmegaRuntimeOptions.disposeSandboxAfterRun`. Bench disposes per task;
   * a long-lived interactive session does not. It is in no receipt
   * and no attestation, so a binding that could not carry it would silently drop the difference.
   */
  readonly disposeAfterRun: boolean;
}

/* ---------------------------------------------------------------------------------------------- */
/* 7. APPROVAL                                                                                      */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceApprovalBinding {
  /** The controller receipt's posture. Core refuses a non-`deny` mode with no handler. */
  readonly mode: "deny" | "require-approval";
  readonly riskThreshold: ToolRiskLevel;
  /**
   * The surface's NAMED posture, which `mode` cannot carry. The TUI's is a four-way axis
   * (`full-access` auto-approves everything, `plan` hard-blocks write/delete/exec, `auto-edit`,
   * `default`); managed's is `review`/`auto`.
   * "TUI always vs managed never" is only the `default` posture.
   */
  readonly posture: string;
  /** How a request reaches a decider. Managed suspends a durable task and resumes over HTTP. */
  readonly transport: "none" | "interactive-terminal" | "durable-task-suspend";
  /** Passed through VERBATIM. `assembleSurface` never substitutes a handler. */
  readonly approveTool?: ToolApprovalHandler;
  /**
   * The effective per-tool approval mode the surface resolved, keyed by tool name. This is the
   * `{mode:"always"}` vs `{mode:"never"}` fork itself (the local agent runtime vs
   * the hosted agent toolkit), stated in one place instead of hidden inside annotations.
   */
  readonly toolApprovalModes: Readonly<Record<string, string>>;
  /** `resolvedRuntime.policy.mode` — the pre-action/syscall authorization posture. */
  readonly policyMode: string;
}

/* ---------------------------------------------------------------------------------------------- */
/* 8. MODEL                                                                                         */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceModelBinding {
  readonly providers: readonly ModelProvider[];
  /** The `agent.model` string that selects from `providers`. */
  readonly agentModel: string;
  /** structured effective route facts, recorded verbatim in the attestation. */
  readonly route: JsonValue;
  /**
   * The TUI can switch vendor MID-TURN; managed cannot. A run whose
   * provider can change under it is not the same measurement as one whose provider cannot.
   */
  readonly midTurnFailover: boolean;
}

/* ---------------------------------------------------------------------------------------------- */
/* 9. BUDGET                                                                                        */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceBudgetBinding {
  /** `MAX_SAFE_INTEGER` for the TUI and managed; 24 for bench `fullProfile`. */
  readonly maxTurns: number;
  readonly toolConcurrency: number;
  /** The controller receipt's budget label: `unbounded`, `warn`, `block`. */
  readonly budgetMode: string;
  /** Managed's per-task reserve/settle: 500k tokens, $2, 30 minutes. */
  readonly spend?: OmegaSpendBudgetPolicy;
  /**
   * `OmegaRuntimeOptions.unboundedTurns` — an explicit removal of the turn boundary, deliberately
   * separate from `maxTurns` in core so no caller relies on a numeric sentinel. It is in no receipt
   * (`runtime.ts`, `:1420`), so it is carried here or it is lost.
   */
  readonly unboundedTurns?: boolean;
  /** The TUI's 300 s provider deadline; absent where no wall-clock deadline is imposed. */
  readonly providerDeadlineMs?: number;
  readonly toolTimeoutMs?: number;
}

/* ---------------------------------------------------------------------------------------------- */
/* 10. MEMORY                                                                                       */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceMemoryBinding {
  /**
   * ABSENT is a real, expressible state, not a missing field. Managed passes NO runtime `memory:` at
   * all (`executor.ts`; `"managed-scoped-memory"` at `:1436,:1467` is a manifest LABEL).
   * The TUI passes a durable `FileMemoryStore` behind a provenance proxy.
   * For transfer this is different, not configured.
   */
  readonly store?: MemoryStore;
  /** `resolvedRuntime.memory.mode` / `.durability` as the surface declares them. */
  readonly mode: string;
  readonly durability: string;
  /**
   * How recalled memory reaches the model, which `store` alone does not answer:
   *   - `none`               nothing is injected;
   *   - `runtime-policy`     the runtime's own memory policy retrieves and injects (the TUI's
   *                          `{scopes:["session","workspace"], topK:8}`, `agent-runtime.ts`);
   *   - `host-prompt-append` the SURFACE concatenates recalled text into the instructions itself
   *                          (managed, `executor.ts`; the TUI's cross-session fact prefix).
   */
  readonly promptInjection: "none" | "runtime-policy" | "host-prompt-append";
  /**
   * `remember`/`recall`/`forget` mounted as TOOLS. Orthogonal to `store`: managed has the tools and
   * no store, which is precisely why the two investigators in audit §5.4 read as contradicting.
   */
  readonly toolLevelRecall: boolean;
  /** structured memory binding facts, recorded verbatim in the attestation. */
  readonly contextFacts: JsonValue;
}

/* ---------------------------------------------------------------------------------------------- */
/* 11. SOCIETY                                                                                      */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceSocietyBinding {
  readonly mode: SurfaceSocietyMode;
  /**
   * `false` records the TUI's OWN self-attestation that society routing executes outside the
   * canonical controller (`live-controller.ts`,
   * `bypass:{kind:"direct-runtime", reason:"TUI society routing executes provider/member runtimes
   * outside the canonical controller."}`). One name over two executions must not read as one.
   */
  readonly executesInsideController: boolean;
  /** structured routing/delegation facts, recorded verbatim in the attestation. */
  readonly declaration: JsonValue;
}

/* ---------------------------------------------------------------------------------------------- */
/* 12. LIFECYCLE SINK                                                                               */
/* ---------------------------------------------------------------------------------------------- */

export interface SurfaceLifecycleEvent {
  readonly stage: string;
  readonly atMs: number;
  readonly detail?: JsonValue;
}

export interface SurfaceToolLifecycleEvent {
  readonly toolName: string;
  readonly phase: "started" | "finished" | "replayed" | "suppressed";
  readonly atMs: number;
  readonly detail?: JsonValue;
}

export interface SurfaceApprovalLifecycleEvent {
  readonly toolName: string;
  readonly phase: "requested" | "resolved";
  readonly atMs: number;
  readonly detail?: JsonValue;
}

/**
 * ONE sink, replacing `TuiEventHandlers` + a second `emitLifecycle` channel, the durable journal +
 * SSE + 16-type channel projection, and the web chat's 150 ms poll-and-re-derive.
 *
 * Every callback is optional to RECEIVE. `onSurfaceAttestation` is never optional to PRODUCE: audit
 * §4 invariant 1 says a surface must not be assemblable without becoming measurable, so
 * `assembleSurface` builds the attestation whether or not anyone listens.
 */
export interface SurfaceLifecycleSink {
  readonly onPhase?: (event: SurfaceLifecycleEvent) => void;
  readonly onTool?: (event: SurfaceToolLifecycleEvent) => void;
  readonly onApproval?: (event: SurfaceApprovalLifecycleEvent) => void;
  readonly onDone?: (output: RunOutput) => void;
  readonly onError?: (error: unknown) => void;
  readonly onSurfaceAttestation?: (attestation: SurfaceParityAttestation) => void;
  readonly onExecutionComposition?: (attestation: OmegaExecutionCompositionAttestation) => void;
}

/* ---------------------------------------------------------------------------------------------- */
/* THE BINDING                                                                                      */
/* ---------------------------------------------------------------------------------------------- */

/**
 * Everything one surface supplies for ONE dispatch.
 *
 * Per-dispatch, not per-process, because that is what the surfaces already do: managed builds its
 * agent spec per task with recalled lessons folded in and the TUI rebuilds
 * its dispatch spec and re-attests per turn. A binding is therefore
 * cheap to construct and is the unit the attestation describes.
 */
export interface OmegaSurfaceBinding {
  readonly protocol: typeof OMEGA_SURFACE_BINDING_PROTOCOL;
  /** Stable id of THIS dispatch: the bench task id, the managed task id, the TUI turn key. */
  readonly executionId: string;
  readonly surface: SurfaceDescriptorBinding;
  readonly composition: SurfaceCompositionBinding;
  readonly prompt: SurfacePromptBinding;
  readonly tools: SurfaceToolBinding;
  readonly browser: SurfaceBrowserBinding;
  readonly sandbox: SurfaceSandboxBinding;
  readonly approval: SurfaceApprovalBinding;
  readonly model: SurfaceModelBinding;
  readonly budget: SurfaceBudgetBinding;
  readonly memory: SurfaceMemoryBinding;
  readonly society: SurfaceSocietyBinding;
  readonly lifecycle: SurfaceLifecycleSink;
  /**
   * Differences from other surfaces this surface states are DECISIONS, not drift.
   *
   * This member is what lets a unification gate stay on. AUDIT §6 names the axes that must be
   * reported and never normalised — the `rm` denylist compensating for a non-ephemeral operator
   * machine, managed's fail-closed browser origins, the four-way operator approval axis, the
   * fail-open/fail-closed verifier split. Forcing any of those equal is a security regression; not
   * declaring them means the gate fires on every run and gets turned off. A declaration removes
   * nothing from the report: the divergence is still compared, still listed, and still makes the two
   * surfaces non-interchangeable. It only records that somebody decided.
   */
  readonly declaredDivergences?: readonly SurfaceDeclaredDivergence[];
}

/** The agent spec `assembleSurface` derives from a binding. Exported for migration call sites. */
export function surfaceBindingAgentSpec(binding: OmegaSurfaceBinding): AgentSpec {
  return {
    id: binding.surface.agentId,
    name: binding.surface.agentName,
    instructions: effectiveSurfaceInstructions(binding),
    model: binding.model.agentModel,
    tools: [...binding.tools.inventory.map((tool) => tool.name)].sort(compareStrings)
  };
}

/**
 * The prompt actually handed to the model.
 *
 * Completion instructions are appended exactly when the surface says it has not already applied
 * them, through the composition's own `composeInstructions` — so the 4,168 characters alpha declares
 * are never appended twice and never silently dropped.
 */
export function effectiveSurfaceInstructions(binding: OmegaSurfaceBinding): string {
  return binding.prompt.completionInstructionsApplied
    ? binding.prompt.instructions
    : binding.composition.runtime.composeInstructions(binding.prompt.instructions);
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new TypeError(`surface binding ${field} must be a normalized non-empty string`);
  }
  return value;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
