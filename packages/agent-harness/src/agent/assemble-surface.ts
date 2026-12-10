// Surface assembly — one concern: turn an `OmegaSurfaceBinding` into a runnable agent AND, in the
// same act, the attestation that says what was assembled.
//
// AUDIT INVARIANT 1: a surface must
// not be assemblable without becoming measurable. That is enforced structurally here rather than by
// convention — there is no code path through `assembleSurface` that returns a controller and no
// attestation, and no separate "please also attest" call a surface can forget. Today only two of the
// six surfaces attest at all (`executor.ts:1454`, `live-controller.ts:3582`) precisely because
// attesting is a second, optional step everywhere.
//
// WHAT THIS DOES NOT DO:
//   - It does not harmonize. Sandbox factory, approval handler, providers, organ wiring and trace
//     sink are forwarded VERBATIM. Audit §D: unifying the TUI's `rm` denylist with managed's
//     permissiveness in either direction is a regression, and a binding that let a benchmark
//     "supply" origins or approval to reach parity would let a benchmark configure away a
//     fail-closed product default.
//   - It does not decide a verifier posture. `isolationUnavailable` comes from the profile's own
//     declaration and can only be read here, never chosen.
//   - It is not wired into any surface's run path. Nothing below is reachable from the TUI, managed,
//     chat, desktop or bench today; this phase is additive.

import {
  ProviderRegistry,
  ToolRegistry,
  attestOmegaSurface,
  createCanonicalAgentController,
  type AgentSpec,
  type CanonicalAgentController,
  type CanonicalResolvedRuntimeManifest,
  type CanonicalResolvedRuntimeValue,
  type JsonValue,
  type OmegaExecutionCompositionAttestation,
  type OmegaSurfaceDeclaration,
  type RunInput,
  type RunOutput,
  type OmegaRuntimeRunOptions,
  type TraceEvent,
  type TraceSink
} from "@omega/core";

import {
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE,
  OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED
} from "./runtime-composition.js";
import {
  surfaceBindingAgentSpec,
  type OmegaSurfaceBinding
} from "./surface-binding.js";
import { assertOmegaSurfaceBinding } from "./surface-binding-validation.js";
import {
  knownSurfaceFact,
  surfaceParityFactsFromHarnessComposition,
  unknownSurfaceFact,
  type SurfaceParityAttestation,
  type SurfaceParityDescriptor,
  type SurfaceParityValue,
  type SurfaceVerifierIdentity
} from "./surface-parity-attestation.js";

export const OMEGA_ASSEMBLED_SURFACE_PROTOCOL = "omega-assembled-surface/v1" as const;

const DELEGATE_SOCIETY_TOOL_NAME = "delegate_to_society";

/**
 * A runnable agent plus the composition record of the agent that was built.
 *
 * `attestation` is never optional and never absent. When the strict composition identity cannot be
 * sealed, the five facts it would have supplied are reported `unknown` with the sealing failure as
 * their stated reason — the surface still runs (assembly must not change what a surface DOES) and
 * still cannot claim a fact it did not establish.
 */
export interface AssembledSurface {
  readonly protocol: typeof OMEGA_ASSEMBLED_SURFACE_PROTOCOL;
  readonly binding: OmegaSurfaceBinding;
  readonly surface: SurfaceParityDescriptor;
  /** The runnable agent: the live canonical controller and the spec to dispatch on it. */
  readonly controller: CanonicalAgentController;
  readonly agentSpec: AgentSpec;
  /** Whether the controller was built here or supplied by a surface that owns it across dispatches. */
  readonly controllerOrigin: "assembled" | "surface-owned";
  readonly attestation: SurfaceParityAttestation;
  readonly executionComposition?: OmegaExecutionCompositionAttestation;
  /** `controller.run(agentSpec, …)` with the lifecycle sink's terminal callbacks attached. */
  run(input: RunInput, options?: OmegaRuntimeRunOptions): Promise<RunOutput>;
}

/**
 * Build the runnable agent a binding describes, and its attestation, in one act.
 *
 * Throws only on a binding that cannot be honestly assembled (see `assertOmegaSurfaceBinding`) or on
 * a surface-owned controller whose identity contradicts the binding — both are statements that were
 * never true, not runtime conditions.
 */
export function assembleSurface(binding: OmegaSurfaceBinding): AssembledSurface {
  assertOmegaSurfaceBinding(binding);
  const agentSpec = surfaceBindingAgentSpec(binding);
  const supplied = binding.composition.controller;
  const controller = supplied ?? buildController(binding);
  // Run on BOTH paths. A surface-owned controller can contradict the binding outright; an assembled
  // one can still disagree when core derives the manifest itself (`resolvedRuntimeSource:
  // "runtime-default"`), where the binding's memory/sandbox/policy facts are declarations nothing
  // else checks. Either way an attestation that describes a controller it does not match is false.
  assertControllerMatchesBinding(binding, controller);

  const mountedToolNames = agentSpec.tools ?? [];
  assertSocietyModeMatchesInventory(binding, mountedToolNames);

  assertOrganPostureMatchesWiring(binding);

  // ONE attestor, in `@omega/core`, shared with managed. Before this the sealing/degradation logic
  // lived inline here, which is precisely why a surface built BELOW this package (managed's
  // controller is constructed in core) could not have it: the invariant "assembling implies
  // measuring" was enforced only for callers that could reach `@omega/agent-harness`.
  const { attestation, executionComposition } = attestOmegaSurface({
    declaration: surfaceDeclarationFromBinding(binding),
    composition: {
      controller,
      agent: agentSpec,
      mountedToolNames,
      executionId: binding.executionId,
      surface: {
        surfaceName: binding.surface.id,
        presentationMode: binding.surface.presentationMode,
        transportMode: binding.surface.transportMode
      },
      modelRoute: binding.model.route,
      memoryContext: binding.memory.contextFacts,
      societyDeclaration: binding.society.declaration,
      sandboxIdentity: binding.sandbox.identityFacts,
      rsi: binding.composition.rsi
    }
  });

  binding.lifecycle.onSurfaceAttestation?.(attestation);
  if (executionComposition !== undefined) {
    binding.lifecycle.onExecutionComposition?.(executionComposition);
  }

  return Object.freeze({
    protocol: OMEGA_ASSEMBLED_SURFACE_PROTOCOL,
    binding,
    surface: attestation.surface,
    controller,
    agentSpec,
    controllerOrigin: supplied === undefined ? ("assembled" as const) : ("surface-owned" as const),
    attestation,
    ...(executionComposition !== undefined ? { executionComposition } : {}),
    async run(input: RunInput, options?: OmegaRuntimeRunOptions): Promise<RunOutput> {
      try {
        const output = await controller.run(agentSpec, input, options);
        binding.lifecycle.onDone?.(output);
        return output;
      } catch (error) {
        binding.lifecycle.onError?.(error);
        throw error;
      }
    }
  });
}

/**
 * Project the binding onto the core-owned declaration — the measurable half of what a surface states.
 *
 * The binding is deliberately WIDER than the declaration: it also carries the sandbox factory, the
 * approval handler, the providers, the organ wiring and the trace sink, because it must be able to
 * BUILD the agent. Those have no place in the declaration, which only has to make the agent legible.
 * Keeping the two apart is what let managed adopt the contract at all: its controller construction
 * (pre-action authorizer, syscall table, bounded nested runtime, organ activation segments) is not
 * expressible as a binding and must not be, so managed supplies the declaration and its own
 * controller — the same relationship the TUI already has through `composition.controller`.
 *
 * `societyMode` is always supplied even though `attestOmegaSurface` ignores it whenever a
 * `delegate_to_society` tool is mounted: it is the value the degraded path reports when the
 * composition cannot be sealed and the mounted inventory therefore cannot be observed.
 */
function surfaceDeclarationFromBinding(binding: OmegaSurfaceBinding): OmegaSurfaceDeclaration {
  return {
    surfaceId: binding.surface.id,
    browserOriginPolicy: binding.browser.originPolicy,
    sandboxRestrictions: knownSurfaceFact(binding.sandbox.restrictions),
    organPosture: knownSurfaceFact(binding.composition.organPosture.posture),
    verifier: resolveVerifierFact(binding),
    maxTurns: knownSurfaceFact(binding.budget.maxTurns),
    societyMode: knownSurfaceFact(binding.society.mode),
    ...(binding.declaredDivergences !== undefined
      ? { declaredDivergences: binding.declaredDivergences }
      : {})
  };
}

function buildController(binding: OmegaSurfaceBinding): CanonicalAgentController {
  const providers = new ProviderRegistry();
  for (const provider of binding.model.providers) providers.register(provider);
  const tools = new ToolRegistry(
    binding.tools.validateInput === undefined ? {} : { validateInput: binding.tools.validateInput }
  );
  for (const tool of binding.tools.inventory) tools.register(tool);
  const organs = binding.composition.organs ?? {};
  const trace = surfaceTraceSink(binding);

  return createCanonicalAgentController({
    runtimeOptions: {
      providers,
      tools,
      // VERBATIM. A wrapper here would change the sandbox factory's implementation revision in every
      // attestation and, worse, would be the place a "uniform" sandbox could be introduced.
      sandboxFactory: binding.sandbox.factory,
      disposeSandboxAfterRun: binding.sandbox.disposeAfterRun,
      ...(binding.sandbox.isolatedVerifierFactory !== undefined
        ? { executedVerifierSandboxFactory: binding.sandbox.isolatedVerifierFactory }
        : {}),
      ...(binding.approval.approveTool !== undefined
        ? { approveTool: binding.approval.approveTool }
        : {}),
      ...(binding.memory.store !== undefined ? { memory: binding.memory.store } : {}),
      ...(trace !== undefined ? { trace } : {}),
      ...(binding.composition.middleware !== undefined ? { middleware: binding.composition.middleware } : {}),
      maxTurns: binding.budget.maxTurns,
      ...(binding.budget.unboundedTurns === true ? { unboundedTurns: true } : {}),
      toolConcurrency: binding.budget.toolConcurrency,
      approvalRiskThreshold: binding.approval.riskThreshold,
      ...(binding.budget.spend !== undefined ? { spendBudget: binding.budget.spend } : {}),
      ...organs
    },
    organProfileId: binding.composition.organProfileId,
    budgetMode: binding.budget.budgetMode,
    approvalMode: binding.approval.mode,
    ...(binding.composition.resolvedRuntimeSource === "runtime-default"
      ? {}
      : {
          resolvedRuntime: applyOrganConfigOverrides(
            binding.composition.runtime.createResolvedRuntimeManifest({
              runtimeOrgans: organs,
              approvalMode: binding.approval.mode,
              riskThreshold: binding.approval.riskThreshold,
              memoryMode: binding.memory.mode,
              durability: binding.memory.durability,
              sandboxKind: binding.sandbox.kind,
              policyMode: binding.approval.policyMode,
              budgetMode: binding.budget.budgetMode
            }),
            binding.composition.resolvedRuntimeOrganConfigs
          )
        })
  });
}

/**
 * Replace the profile-derived config of named organs with the surface's declared config.
 *
 * A key that names no organ in the manifest is refused rather than ignored: a silently dropped
 * override would make an attestation differ from the surface it claims to describe, which is the
 * exact failure mode this whole module exists to stop.
 */
function applyOrganConfigOverrides(
  manifest: CanonicalResolvedRuntimeManifest,
  overrides: Readonly<Record<string, CanonicalResolvedRuntimeValue>> | undefined
): CanonicalResolvedRuntimeManifest {
  if (overrides === undefined) return manifest;
  const present = new Set(manifest.organs.map((organ) => organ.id));
  const unknown = Object.keys(overrides).filter((id) => !present.has(id));
  if (unknown.length > 0) {
    throw new TypeError(
      "surface binding composition.resolvedRuntimeOrganConfigs names organs that are not active in " +
        `this composition: ${unknown.sort().join(", ")}`
    );
  }
  return {
    ...manifest,
    organs: manifest.organs.map((organ) =>
      Object.prototype.hasOwnProperty.call(overrides, organ.id)
        ? { id: organ.id, config: overrides[organ.id] as CanonicalResolvedRuntimeValue }
        : organ
    )
  };
}

/**
 * The controller is authority for what runs; the binding is authority for what is reported. When
 * they disagree the record would be false, so the disagreement is the error.
 */
function assertControllerMatchesBinding(
  binding: OmegaSurfaceBinding,
  controller: CanonicalAgentController
): void {
  const identity = controller.receipt.identity;
  const mismatches: string[] = [];
  const check = (field: string, actual: unknown, declared: unknown): void => {
    if (actual !== declared) {
      mismatches.push(`${field}: controller ${JSON.stringify(actual)} vs binding ${JSON.stringify(declared)}`);
    }
  };
  check("composition.organProfileId", identity.organProfileId, binding.composition.organProfileId);
  check("budget.budgetMode", identity.budgetMode, binding.budget.budgetMode);
  check("budget.maxTurns", identity.scheduling.turns.maxTurns, binding.budget.maxTurns);
  check(
    "budget.toolConcurrency",
    identity.scheduling.tools.defaultConcurrency,
    binding.budget.toolConcurrency
  );
  check("approval.mode", identity.resolvedRuntime.approval.mode, binding.approval.mode);
  check(
    "approval.riskThreshold",
    identity.resolvedRuntime.approval.riskThreshold,
    binding.approval.riskThreshold
  );
  check("memory.mode", identity.resolvedRuntime.memory.mode, binding.memory.mode);
  check("memory.durability", identity.resolvedRuntime.memory.durability, binding.memory.durability);
  check("sandbox.kind", identity.resolvedRuntime.sandbox.kind, binding.sandbox.kind);
  check("approval.policyMode", identity.resolvedRuntime.policy.mode, binding.approval.policyMode);
  if (mismatches.length > 0) {
    throw new TypeError(
      `surface binding contradicts the controller it describes (${mismatches.join("; ")})`
    );
  }
}

/**
 * The declared organ posture must match the wiring being assembled.
 *
 * Without this, `organPosture` would be a label a surface types rather than a fact about the agent
 * that runs — which is exactly what `OMEGA_AGENT_LOOP_ORGANS` was: declared, parsed, and unrelated to
 * anything built. `flagship` means at least one organ is wired; `lean` means none is.
 *
 * A SURFACE-OWNED controller is exempt from the `lean` direction only in the sense that the wiring
 * shown here is the one the surface reports having built; `assembleSurface` never reaches into a
 * controller to enumerate organs, because core validates only organ IDs and not their presence.
 */
function assertOrganPostureMatchesWiring(binding: OmegaSurfaceBinding): void {
  const declared = binding.composition.organPosture;
  if (declared === null || typeof declared !== "object") {
    throw new TypeError("surface binding composition.organPosture must be a resolution record");
  }
  if (declared.posture !== "flagship" && declared.posture !== "lean") {
    throw new TypeError("surface binding composition.organPosture.posture must be flagship or lean");
  }
  const wired = Object.keys(binding.composition.organs ?? {}).length > 0;
  if (declared.posture === "flagship" && !wired) {
    throw new TypeError(
      "surface binding declares composition.organPosture \"flagship\" but supplies no organ wiring"
    );
  }
  if (declared.posture === "lean" && wired) {
    throw new TypeError(
      "surface binding declares composition.organPosture \"lean\" but supplies organ wiring " +
        `(${Object.keys(binding.composition.organs ?? {}).sort().join(", ")})`
    );
  }
}

/**
 * A mounted `delegate_to_society` proves society is reachable inside the envelope, and
 * `surfaceParityAttestationFromExecutionComposition` refuses any other mode alongside it. Catching
 * the contradiction here names the BINDING field instead of failing inside the projection.
 */
function assertSocietyModeMatchesInventory(
  binding: OmegaSurfaceBinding,
  mountedToolNames: readonly string[]
): void {
  const mounted = mountedToolNames.includes(DELEGATE_SOCIETY_TOOL_NAME);
  if (mounted && binding.society.mode !== "delegate-tool") {
    throw new TypeError(
      `surface binding society.mode "${binding.society.mode}" contradicts a mounted ` +
        `${DELEGATE_SOCIETY_TOOL_NAME} tool`
    );
  }
  if (binding.society.mode === "delegate-tool" && !mounted) {
    throw new TypeError(
      `surface binding society.mode "delegate-tool" requires a mounted ${DELEGATE_SOCIETY_TOOL_NAME} tool`
    );
  }
}

/**
 * The verifier THIS assembly actually runs.
 *
 * Read, never chosen: `isolationUnavailable` is the profile's own declaration
 * (`declaredExecutedVerificationIsolationPolicy`), which is what stopped a profile RENAME from
 * disarming a fail-closed gate. Two things may weaken the reported identity and nothing may
 * strengthen it:
 *   1. A declared substitution — the TUI swapping in a model-skeptic verifier.
 *   2. A sandbox that cannot stage an isolated attempt — managed's exact case, where core installs
 *      the always-accepting stub (`runtime.ts:1201-1212, 409-419`).
 */
function resolveVerifierFact(
  binding: OmegaSurfaceBinding
): SurfaceParityValue<SurfaceVerifierIdentity> {
  const composition = binding.composition.runtime;
  const declared = surfaceParityFactsFromHarnessComposition({
    profile: composition.profile,
    executedVerification: composition.provenance.executedVerification
  }).verifier;
  if (!declared.known) return declared;

  const substitution = binding.composition.verifierSubstitution;
  const identity: SurfaceVerifierIdentity = substitution !== undefined
    ? {
        mode: substitution.mode,
        isolationUnavailable: declared.value.isolationUnavailable,
        implementationId: substitution.implementationId
      }
    : declared.value.mode === "executed-spec" && !binding.sandbox.isolatedVerifierAttemptSupported
      ? {
          ...declared.value,
          implementationId: OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNAVAILABLE
        }
      : declared.value;

  // Inherited from bench-surface-attestation.ts D1: an identity that literally means "unidentified"
  // cannot separate a real isolated verifier from an always-accepting stub, and reporting it as an
  // established fact launders the audit's largest transfer break through the gate meant to catch it.
  if (identity.implementationId === OMEGA_EXECUTED_VERIFIER_IMPLEMENTATION_UNIDENTIFIED) {
    return unknownSurfaceFact(
      "the executed verifier was supplied by the host and carries no implementation identity, so " +
        "a real isolated verifier cannot be told apart from an always-accepting stub"
    );
  }
  return knownSurfaceFact(identity);
}

/**
 * The binding's own trace sink, fanned out to the lifecycle sink.
 *
 * Byte-identical when there is nothing to fan out: with no lifecycle listeners the binding's sink is
 * returned unwrapped, and with neither, no trace option is set at all. The binding's sink is always
 * called first and its result is awaited, so the projection cannot reorder or swallow it.
 */
function surfaceTraceSink(binding: OmegaSurfaceBinding): TraceSink | undefined {
  const own = binding.composition.trace;
  const sink = binding.lifecycle;
  const listens =
    sink.onPhase !== undefined || sink.onTool !== undefined || sink.onApproval !== undefined;
  if (!listens) return own;
  return {
    async record(event: TraceEvent): Promise<void> {
      await own?.record(event);
      projectTraceEvent(sink, event);
    }
  };
}

function projectTraceEvent(
  sink: OmegaSurfaceBinding["lifecycle"],
  event: TraceEvent
): void {
  const atMs = Date.parse(event.timestamp);
  const detail = event.data as JsonValue;
  const toolName = typeof event.data["name"] === "string" ? event.data["name"] : "";
  if (event.kind === "tool.approval.requested" || event.kind === "tool.approval.resolved") {
    sink.onApproval?.({
      toolName,
      phase: event.kind === "tool.approval.requested" ? "requested" : "resolved",
      atMs,
      detail
    });
    return;
  }
  const toolPhase = TOOL_TRACE_PHASES[event.kind];
  if (toolPhase !== undefined) {
    sink.onTool?.({ toolName, phase: toolPhase, atMs, detail });
    return;
  }
  sink.onPhase?.({ stage: event.kind, atMs, detail });
}

const TOOL_TRACE_PHASES: Readonly<Record<string, "started" | "finished" | "replayed" | "suppressed">> =
  Object.freeze({
    "tool.started": "started",
    "tool.finished": "finished",
    "tool.replayed": "replayed",
    "tool.repeat_suppressed": "suppressed"
  });
