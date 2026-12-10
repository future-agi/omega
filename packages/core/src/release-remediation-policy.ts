/**
 * Keeps a release scorecard's remediation advice consistent with its score.
 *
 * A development-policy release scored 100/100 `promotable` while its own
 * scorecard listed two CRITICAL remediation recommendations telling the
 * operator to attach communication evidence "before release promotion"
 * (OMEGA-QA-017). Two things were wrong, and both are fixed here:
 *
 * 1. Severity was hardcoded. "Critical" has to mean "this blocks promotion
 *    under THIS policy". Evidence a policy does not require is advice, not a
 *    blocker, so its priority is lowered to `warning`.
 * 2. Nothing enforced the pairing. A scorecard that still carries a critical
 *    recommendation cannot also read 100/100 `promotable`: if the evidence
 *    really is required and missing, the gate failed and the score must show
 *    it.
 */
import type { AgentReleasePolicy } from "./releases.js";
import type { JsonObject } from "./types.js";

export type ReleaseRemediationPriority = "info" | "warning" | "critical";

/**
 * Release-policy flags that make a remediation action promotion-blocking.
 * An action with no entry keeps whatever priority its producer declared.
 */
const RELEASE_REMEDIATION_POLICY_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = {
  attach_communication_profile: ["requireWorkflowCommunicationProfileEvidence"],
  repair_communication_profile: ["requireWorkflowCommunicationProfileEvidence"],
  attach_communication_policy: ["requireWorkflowCommunicationPolicyEvidence"],
  promote_communication_policy: ["requireWorkflowCommunicationPolicyEvidence"],
  repair_communication_policy: ["requireWorkflowCommunicationPolicyEvidence"],
  attach_a2a_trust_evidence: ["requireA2ATrustEvidence", "requireA2ATrustReady"],
  repair_a2a_trust_dispatch: ["requireA2ATrustEvidence", "requireA2ATrustReady"],
  close_a2a_trust_recovery: ["requireA2ATrustRecoveryClosure"],
  rehearse_a2a_trust_recovery: ["requireA2ATrustRecoveryRehearsal"],
  attach_shared_memory_lease_evidence: ["requireSharedMemoryLeaseEvidence", "requireSharedMemoryLeaseSafety"],
  attach_shared_memory_lease_learning: ["requireSharedMemoryLeaseLearningEvidence", "requireSharedMemoryLeaseLearningApplied"],
  attach_optimization_evidence: ["requireOptimizationEvidence", "requireOptimizationAccepted"],
  attach_workflow_optimization_evidence: ["requireWorkflowOptimizationEvidence", "requireWorkflowOptimizationAccepted"],
  attach_model_route_policy: ["requireModelRoutePolicyEvidence"],
  attach_ship_cockpit_route_dispatch: ["requireShipCockpitRouteDispatchEvidence"],
  attach_launch_evidence_command_center: ["requireLaunchEvidenceCommandCenterEvidence", "requireLaunchEvidenceCommandCenterReady"],
  attach_agent_orchestration_receipt: ["requireAgentOrchestrationReceiptEvidence", "requireAgentOrchestrationReceiptReady"],
  attach_delegated_work_evidence: ["requireDelegatedWorkEvidence", "requireDelegatedWorkReady"]
};

/**
 * True when the release policy requires the evidence this action attaches, so
 * a missing item genuinely blocks promotion. Unknown actions are treated as
 * required: an action nobody mapped keeps its declared severity.
 */
export function releaseRemediationActionRequiredByPolicy(
  action: string,
  policy: AgentReleasePolicy
): boolean {
  const flags = RELEASE_REMEDIATION_POLICY_REQUIREMENTS[action];
  if (flags === undefined) {
    return true;
  }
  const record = policy as unknown as Record<string, unknown>;
  return flags.some((flag) => record[flag] === true);
}

/**
 * Resolves the priority a remediation action carries under a release policy.
 * `critical` survives only when the policy requires that evidence.
 */
export function resolveReleaseRemediationPriority(
  action: string,
  declared: ReleaseRemediationPriority,
  policy: AgentReleasePolicy
): ReleaseRemediationPriority {
  if (declared !== "critical") {
    return declared;
  }
  return releaseRemediationActionRequiredByPolicy(action, policy) ? "critical" : "warning";
}

/**
 * Rewrites every `recommendations` array reachable in a scorecard section so
 * its priorities reflect the release policy. Sections without recommendations
 * are returned unchanged.
 */
export function applyReleaseRemediationPolicy(
  section: JsonObject,
  policy: AgentReleasePolicy
): JsonObject {
  const recommendations = section.recommendations;
  if (!Array.isArray(recommendations)) {
    return section;
  }
  return {
    ...section,
    recommendations: recommendations.map((item) => {
      if (!isJsonObject(item) || typeof item.action !== "string") {
        return item;
      }
      const declared = isPriority(item.priority) ? item.priority : "info";
      return { ...item, priority: resolveReleaseRemediationPriority(item.action, declared, policy) };
    })
  };
}

/** Every remediation action still marked critical across the given sections. */
export function criticalReleaseRemediationActions(sections: readonly JsonObject[]): string[] {
  return sections.flatMap((section) => {
    const recommendations = section.recommendations;
    if (!Array.isArray(recommendations)) {
      return [];
    }
    return recommendations
      .filter((item): item is JsonObject => isJsonObject(item) && item.priority === "critical")
      .map((item) => (typeof item.action === "string" ? item.action : "unknown"));
  });
}

export interface ReleaseScorecardRemediationConsistency {
  readonly score: number;
  readonly readiness: string;
  readonly criticalRemediationActions: readonly string[];
  /** True when the score/readiness pair was lowered to match the advice. */
  readonly adjusted: boolean;
}

/**
 * Enforces the invariant that a scorecard cannot report a perfect score or a
 * promotable readiness while it still carries critical remediation items.
 *
 * This is a consistency guard, not a scoring rule: when the gate set and the
 * remediation set agree, the gate has already failed and nothing changes here.
 */
export function reconcileReleaseScorecardRemediation(input: {
  readonly score: number;
  readonly readiness: string;
  readonly sections: readonly JsonObject[];
}): ReleaseScorecardRemediationConsistency {
  const criticalRemediationActions = criticalReleaseRemediationActions(input.sections);
  const terminal = input.readiness === "promoted"
    || input.readiness === "rolled_back"
    || input.readiness === "archived";
  if (criticalRemediationActions.length === 0 || terminal) {
    return {
      score: input.score,
      readiness: input.readiness,
      criticalRemediationActions,
      adjusted: false
    };
  }
  const score = Math.min(input.score, 99);
  const readiness = input.readiness === "promotable" ? "needs_review" : input.readiness;
  return {
    score,
    readiness,
    criticalRemediationActions,
    adjusted: score !== input.score || readiness !== input.readiness
  };
}

function isPriority(value: unknown): value is ReleaseRemediationPriority {
  return value === "info" || value === "warning" || value === "critical";
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
