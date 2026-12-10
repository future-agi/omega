// Surface binding validation — one concern: refuse a binding that cannot be honestly assembled.
//
// Split from `surface-binding.ts` so the type stays readable as a declaration. Every rule below is a
// REFUSAL TO GUESS, and none of them relaxes a surface's posture: the cross-member rules are
// consistency rules only (a browser session that contradicts its own origin policy, a non-deny
// approval mode with no handler, a host-state-dependent tool inventory that names no source, a
// verifier substitution that tries to strengthen rather than weaken).

import {
  OMEGA_SURFACE_BINDING_PROTOCOL,
  type OmegaSurfaceBinding,
  type SurfaceApprovalBinding,
  type SurfaceBrowserBinding,
  type SurfaceBudgetBinding,
  type SurfaceModelBinding,
  type SurfacePromptBinding,
  type SurfaceSandboxBinding,
  type SurfaceToolBinding,
  type SurfaceVerifierSubstitution
} from "./surface-binding.js";
import type { SurfaceOrganPostureResolution } from "./surface-organ-posture.js";
import { normalizeDeclaredDivergences } from "./surface-parity-attestation.js";

/**
 * Reject a binding that cannot be honestly assembled.
 *
 * Every check here is a REFUSAL to guess. None of them relaxes a surface's posture: the only
 * cross-member rules are consistency rules (a browser session that contradicts its origin policy, a
 * non-deny approval mode with no handler, a host-state-dependent inventory that names no source).
 */
export function assertOmegaSurfaceBinding(binding: OmegaSurfaceBinding): OmegaSurfaceBinding {
  if (binding === null || typeof binding !== "object") {
    throw new TypeError("surface binding must be an object");
  }
  if (binding.protocol !== OMEGA_SURFACE_BINDING_PROTOCOL) {
    throw new TypeError(
      `surface binding protocol must be ${OMEGA_SURFACE_BINDING_PROTOCOL}`
    );
  }
  requireText(binding.executionId, "executionId");
  requireText(binding.surface.id, "surface.id");
  requireText(binding.surface.presentationMode, "surface.presentationMode");
  requireText(binding.surface.transportMode, "surface.transportMode");
  requireText(binding.surface.agentId, "surface.agentId");
  requireText(binding.surface.agentName, "surface.agentName");
  requireText(binding.composition.organProfileId, "composition.organProfileId");
  assertOrganPosture(binding.composition.organPosture);
  if (
    binding.composition.resolvedRuntimeSource !== "composition" &&
    binding.composition.resolvedRuntimeSource !== "runtime-default"
  ) {
    throw new TypeError(
      "surface binding composition.resolvedRuntimeSource must be composition or runtime-default"
    );
  }
  if (
    binding.composition.rsi === null ||
    typeof binding.composition.rsi !== "object" ||
    typeof binding.composition.rsi.enabled !== "boolean"
  ) {
    throw new TypeError("surface binding composition.rsi must declare a boolean enabled and a state");
  }
  // A composition-supplied organ config has nothing to override when core is deriving the manifest.
  if (
    binding.composition.resolvedRuntimeSource === "runtime-default" &&
    binding.composition.resolvedRuntimeOrganConfigs !== undefined
  ) {
    throw new TypeError(
      "surface binding composition.resolvedRuntimeOrganConfigs requires resolvedRuntimeSource \"composition\""
    );
  }
  requireText(binding.prompt.instructions, "prompt.instructions");
  assertPromptSegments(binding.prompt);
  assertTools(binding.tools);
  assertBrowser(binding.browser);
  assertSandbox(binding.sandbox);
  assertApproval(binding.approval);
  assertModel(binding.model);
  assertBudget(binding.budget);
  requireText(binding.memory.mode, "memory.mode");
  requireText(binding.memory.durability, "memory.durability");
  assertVerifierSubstitution(binding.composition.verifierSubstitution);
  // Validated at BINDING time, not only when an attestation is built: a rationale that names no real
  // axis would otherwise be discovered by whoever runs the gate, long after whoever wrote it.
  normalizeDeclaredDivergences(binding.declaredDivergences);
  return binding;
}

/**
 * The posture must be a resolution, not a bare string.
 *
 * `source` and `reason` are required because the whole point of the member is that the decision is
 * ATTRIBUTABLE: `OMEGA_AGENT_LOOP_ORGANS` was inert for months precisely because "organs are on" was
 * a value nobody could trace to a decider.
 */
function assertOrganPosture(posture: SurfaceOrganPostureResolution): void {
  if (posture === null || typeof posture !== "object") {
    throw new TypeError("surface binding composition.organPosture must be a resolution record");
  }
  if (posture.posture !== "flagship" && posture.posture !== "lean") {
    throw new TypeError("surface binding composition.organPosture.posture must be flagship or lean");
  }
  if (
    posture.source !== "flag" &&
    posture.source !== "env" &&
    posture.source !== "surface-default" &&
    posture.source !== "observed-wiring"
  ) {
    throw new TypeError(
      "surface binding composition.organPosture.source must be flag, env, surface-default or " +
        "observed-wiring"
    );
  }
  if (posture.surfaceDefault !== "flagship" && posture.surfaceDefault !== "lean") {
    throw new TypeError(
      "surface binding composition.organPosture.surfaceDefault must be flagship or lean"
    );
  }
  requireText(posture.reason, "composition.organPosture.reason");
}

function assertPromptSegments(prompt: SurfacePromptBinding): void {
  if (!Array.isArray(prompt.segments)) {
    throw new TypeError("surface binding prompt.segments must be an array");
  }
  for (const segment of prompt.segments) {
    requireText(segment.id, "prompt.segments[].id");
    if (!Number.isSafeInteger(segment.chars) || segment.chars < 0) {
      throw new TypeError("surface binding prompt.segments[].chars must be a non-negative integer");
    }
    if (typeof segment.dispatchVarying !== "boolean") {
      throw new TypeError("surface binding prompt.segments[].dispatchVarying must be boolean");
    }
  }
  if (typeof prompt.completionInstructionsApplied !== "boolean") {
    throw new TypeError("surface binding prompt.completionInstructionsApplied must be boolean");
  }
}

function assertTools(tools: SurfaceToolBinding): void {
  if (!Array.isArray(tools.inventory)) {
    throw new TypeError("surface binding tools.inventory must be an array");
  }
  const names = tools.inventory.map((tool) => requireText(tool.name, "tools.inventory[].name"));
  if (new Set(names).size !== names.length) {
    throw new TypeError("surface binding tools.inventory must not contain duplicate names");
  }
  if (tools.reproducibility !== "deterministic" && tools.reproducibility !== "host-state-dependent") {
    throw new TypeError(
      "surface binding tools.reproducibility must be deterministic or host-state-dependent"
    );
  }
  if (!Array.isArray(tools.hostStateSources)) {
    throw new TypeError("surface binding tools.hostStateSources must be an array");
  }
  // A surface that says its inventory depends on host state must say on WHAT, or the declaration is
  // an unfalsifiable escape hatch; a surface that says it is reproducible may not name sources.
  if (tools.reproducibility === "host-state-dependent" && tools.hostStateSources.length === 0) {
    throw new TypeError(
      "surface binding tools.hostStateSources must name at least one source when the inventory is host-state-dependent"
    );
  }
  if (tools.reproducibility === "deterministic" && tools.hostStateSources.length > 0) {
    throw new TypeError(
      "surface binding tools.hostStateSources must be empty when the inventory is deterministic"
    );
  }
}

function assertBrowser(browser: SurfaceBrowserBinding): void {
  if (
    browser.session !== "none" &&
    browser.session !== "operator-machine" &&
    browser.session !== "daemon-owned"
  ) {
    throw new TypeError("surface binding browser.session must be none, operator-machine or daemon-owned");
  }
  if (
    browser.egressEnforcement !== "none" &&
    browser.egressEnforcement !== "provider-policy" &&
    browser.egressEnforcement !== "pre-egress-wrapper"
  ) {
    throw new TypeError(
      "surface binding browser.egressEnforcement must be none, provider-policy or pre-egress-wrapper"
    );
  }
  if (typeof browser.approvalShortCircuit !== "boolean") {
    throw new TypeError("surface binding browser.approvalShortCircuit must be boolean");
  }
  const policy = browser.originPolicy;
  if (policy === null || typeof policy !== "object") {
    throw new TypeError("surface binding browser.originPolicy must be a known/unknown record");
  }
  if (policy.known === true) {
    const noBrowser = policy.value.kind === "no-browser";
    if (noBrowser !== (browser.session === "none")) {
      throw new TypeError(
        "surface binding browser.session and browser.originPolicy contradict each other: " +
          "a no-browser policy requires session \"none\" and vice versa"
      );
    }
  }
}

function assertSandbox(sandbox: SurfaceSandboxBinding): void {
  if (typeof sandbox.factory !== "function") {
    throw new TypeError("surface binding sandbox.factory must be a function");
  }
  requireText(sandbox.kind, "sandbox.kind");
  const restrictions = sandbox.restrictions;
  if (!Array.isArray(restrictions.commandDenylist) || !Array.isArray(restrictions.forbiddenPaths)) {
    throw new TypeError(
      "surface binding sandbox.restrictions.commandDenylist and forbiddenPaths must be arrays"
    );
  }
  if (typeof restrictions.inheritEnv !== "boolean") {
    throw new TypeError("surface binding sandbox.restrictions.inheritEnv must be boolean");
  }
  if (
    restrictions.confineShell !== "off" &&
    restrictions.confineShell !== "auto" &&
    restrictions.confineShell !== "required" &&
    restrictions.confineShell !== "not-applicable"
  ) {
    throw new TypeError(
      "surface binding sandbox.restrictions.confineShell must be off, auto, required or not-applicable"
    );
  }
  if (typeof sandbox.disposeAfterRun !== "boolean") {
    throw new TypeError("surface binding sandbox.disposeAfterRun must be boolean");
  }
  if (typeof sandbox.isolatedVerifierAttemptSupported !== "boolean") {
    throw new TypeError("surface binding sandbox.isolatedVerifierAttemptSupported must be boolean");
  }
  // Claiming an isolated attempt with no verifier sandbox to stage it in is the exact false-positive
  // audit §D rejected, in the other direction.
  if (sandbox.isolatedVerifierAttemptSupported && sandbox.isolatedVerifierFactory === undefined) {
    throw new TypeError(
      "surface binding sandbox.isolatedVerifierAttemptSupported requires an isolatedVerifierFactory"
    );
  }
  if (
    sandbox.ephemerality !== "ephemeral" &&
    sandbox.ephemerality !== "persistent" &&
    sandbox.ephemerality !== "unverified"
  ) {
    throw new TypeError(
      "surface binding sandbox.ephemerality must be ephemeral, persistent or unverified"
    );
  }
}

function assertApproval(approval: SurfaceApprovalBinding): void {
  if (approval.mode !== "deny" && approval.mode !== "require-approval") {
    throw new TypeError("surface binding approval.mode must be deny or require-approval");
  }
  // Mirrors canonical-agent-controller.ts:249-251, refused here with a binding-shaped message.
  if (approval.mode !== "deny" && typeof approval.approveTool !== "function") {
    throw new TypeError("surface binding approval.mode require-approval needs an approveTool handler");
  }
  requireText(approval.riskThreshold, "approval.riskThreshold");
  requireText(approval.posture, "approval.posture");
  requireText(approval.policyMode, "approval.policyMode");
  if (
    approval.transport !== "none" &&
    approval.transport !== "interactive-terminal" &&
    approval.transport !== "durable-task-suspend"
  ) {
    throw new TypeError(
      "surface binding approval.transport must be none, interactive-terminal or durable-task-suspend"
    );
  }
  if (approval.toolApprovalModes === null || typeof approval.toolApprovalModes !== "object") {
    throw new TypeError("surface binding approval.toolApprovalModes must be a record");
  }
}

function assertModel(model: SurfaceModelBinding): void {
  if (!Array.isArray(model.providers) || model.providers.length === 0) {
    throw new TypeError("surface binding model.providers must contain at least one provider");
  }
  requireText(model.agentModel, "model.agentModel");
  if (!model.providers.some((provider) => provider.id === model.agentModel)) {
    throw new TypeError(
      `surface binding model.agentModel "${model.agentModel}" is not among the bound providers`
    );
  }
  if (typeof model.midTurnFailover !== "boolean") {
    throw new TypeError("surface binding model.midTurnFailover must be boolean");
  }
}

function assertBudget(budget: SurfaceBudgetBinding): void {
  if (!Number.isSafeInteger(budget.maxTurns) || budget.maxTurns < 0) {
    throw new TypeError("surface binding budget.maxTurns must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(budget.toolConcurrency) || budget.toolConcurrency < 1) {
    throw new TypeError("surface binding budget.toolConcurrency must be a positive safe integer");
  }
  requireText(budget.budgetMode, "budget.budgetMode");
}

function assertVerifierSubstitution(
  substitution: SurfaceVerifierSubstitution | undefined
): void {
  if (substitution === undefined) return;
  if (substitution.mode !== "none" && substitution.mode !== "model-skeptic") {
    throw new TypeError(
      "surface binding composition.verifierSubstitution.mode may only weaken a verifier: " +
        "none or model-skeptic"
    );
  }
  requireText(substitution.implementationId, "composition.verifierSubstitution.implementationId");
  requireText(substitution.reason, "composition.verifierSubstitution.reason");
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || value !== value.trim()) {
    throw new TypeError(`surface binding ${field} must be a normalized non-empty string`);
  }
  return value;
}
