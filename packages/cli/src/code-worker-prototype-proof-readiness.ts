import {
  type AgentMailboxSnapshot,
  type JsonObject,
  type JsonValue,
  type OmegaCodeAgentSessionStatus,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import { codeWorkerBriefBlockers } from "./code-worker-readiness.js";
import {
  codeWorkerPatchIntegrationProofToJson,
  type CodeWorkerPatchIntegrationProof
} from "./code-worker-patch-integration-proof.js";

export type CodeWorkerPrototypeProofStatus = "passed" | "blocked" | "attention_required";

export interface CodeWorkerPrototypeProofReadinessInput {
  readonly readinessStatus: OmegaCodeAgentSessionStatus;
  readonly latestEval: OmegaInteractiveWorkerSessionEval | undefined;
  readonly mailbox: AgentMailboxSnapshot | undefined;
  readonly latestSession: OmegaInteractiveWorkerSession | undefined;
  readonly requireReplSession: boolean;
  readonly latestReplSessionRecordId?: string | undefined;
  readonly requirePatchIntegration: boolean;
  readonly requirePatchLifecycle: boolean;
  readonly patchIntegration: CodeWorkerPatchIntegrationProof;
}

export interface CodeWorkerPrototypeProofReadiness {
  readonly proofStatus: CodeWorkerPrototypeProofStatus;
  readonly blockers: readonly string[];
  readonly gates: JsonObject;
}

export function codeWorkerPrototypeProofReadiness(input: CodeWorkerPrototypeProofReadinessInput): CodeWorkerPrototypeProofReadiness {
  const hasReplSession = input.latestReplSessionRecordId !== undefined;
  const blockers = uniqueText([
    ...codeWorkerBriefBlockers(input.readinessStatus, input.latestEval, input.mailbox, input.latestSession),
    ...(input.requireReplSession && !hasReplSession ? ["No saved code-worker REPL session evidence exists."] : []),
    ...(input.requirePatchIntegration ? input.patchIntegration.blockers : [])
  ]);
  const proofStatus = input.readinessStatus === "ready"
    && (!input.requireReplSession || hasReplSession)
    && (!input.requirePatchIntegration || input.patchIntegration.status === "passed")
    ? "passed"
    : input.readinessStatus === "not_started" || (input.requireReplSession && !hasReplSession) || (input.requirePatchIntegration && !input.patchIntegration.passed)
      ? "blocked"
      : "attention_required";
  return {
    proofStatus,
    blockers,
    gates: cleanJsonObject({
      hasInteractiveSession: input.latestSession !== undefined,
      hasEval: input.latestEval !== undefined,
      hasReplSession,
      replSessionRequired: input.requireReplSession,
      latestReplSessionRecordId: input.latestReplSessionRecordId,
      evalPassed: input.latestEval?.status === "passed",
      noPendingMailboxDeliveries: (input.mailbox?.summary.pendingCount ?? 0) === 0,
      noUnresolvedWorkerAsks: (input.latestSession?.metrics.unresolvedWorkerAsks ?? 0) === 0,
      evidenceCoverageRate: input.latestSession?.metrics.evidenceCoverageRate,
      patchIntegrationRequired: input.requirePatchIntegration,
      patchIntegrationStatus: input.patchIntegration.status,
      patchIntegrationPassed: input.patchIntegration.status === "passed",
      patchCaptures: input.patchIntegration.patchCaptures,
      patchPolicyPassed: input.patchIntegration.patchPolicyPassed,
      codeReviewApproved: input.patchIntegration.reviewApproved,
      mergeAcceptedPatch: input.patchIntegration.mergeAcceptedPatch,
      patchLifecycleRequired: input.requirePatchLifecycle,
      restCycleReady: input.patchIntegration.restCycleReady,
      patchReleaseGateConsolidated: input.patchIntegration.patchReleaseGateConsolidated,
      patchIntegration: codeWorkerPatchIntegrationProofToJson(input.patchIntegration)
    })
  };
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  const output: Record<string, JsonValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) {
      continue;
    }
    output[key] = raw as JsonValue;
  }
  return output as JsonObject;
}

function uniqueText(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    output.push(trimmed);
  }
  return output;
}
