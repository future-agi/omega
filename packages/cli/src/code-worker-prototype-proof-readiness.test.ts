import { describe, expect, it } from "vitest";
import {
  type AgentMailboxSnapshot,
  type OmegaInteractiveWorkerSession,
  type OmegaInteractiveWorkerSessionEval
} from "@omega/core";
import { type CodeWorkerPatchIntegrationProof } from "./code-worker-patch-integration-proof.js";
import { codeWorkerPrototypeProofReadiness } from "./code-worker-prototype-proof-readiness.js";

describe("code-worker prototype proof readiness", () => {
  it("passes when continuity is ready and optional gates are not required", () => {
    const readiness = codeWorkerPrototypeProofReadiness({
      readinessStatus: "ready",
      latestEval: evalArtifact("passed"),
      mailbox: mailboxSnapshot({ pendingCount: 0 }),
      latestSession: interactiveSession({ unresolvedWorkerAsks: 0 }),
      requireReplSession: false,
      requirePatchIntegration: false,
      requirePatchLifecycle: false,
      patchIntegration: patchIntegrationProof({ status: "not_required", passed: true })
    });

    expect(readiness).toMatchObject({
      proofStatus: "passed",
      blockers: [],
      gates: {
        hasInteractiveSession: true,
        hasEval: true,
        hasReplSession: false,
        replSessionRequired: false,
        noPendingMailboxDeliveries: true,
        noUnresolvedWorkerAsks: true,
        patchIntegrationRequired: false,
        patchIntegrationStatus: "not_required",
        patchIntegrationPassed: false
      }
    });
  });

  it("blocks when a required REPL session is missing", () => {
    const readiness = codeWorkerPrototypeProofReadiness({
      readinessStatus: "ready",
      latestEval: evalArtifact("passed"),
      mailbox: mailboxSnapshot({ pendingCount: 0 }),
      latestSession: interactiveSession({ unresolvedWorkerAsks: 0 }),
      requireReplSession: true,
      requirePatchIntegration: false,
      requirePatchLifecycle: false,
      patchIntegration: patchIntegrationProof({ status: "not_required", passed: true })
    });

    expect(readiness.proofStatus).toBe("blocked");
    expect(readiness.blockers).toEqual(["No saved code-worker REPL session evidence exists."]);
    expect(readiness.gates).toMatchObject({
      replSessionRequired: true,
      hasReplSession: false
    });
  });

  it("blocks when required patch integration proof is not passed", () => {
    const readiness = codeWorkerPrototypeProofReadiness({
      readinessStatus: "ready",
      latestEval: evalArtifact("passed"),
      mailbox: mailboxSnapshot({ pendingCount: 0 }),
      latestSession: interactiveSession({ unresolvedWorkerAsks: 0 }),
      requireReplSession: false,
      requirePatchIntegration: true,
      requirePatchLifecycle: true,
      patchIntegration: patchIntegrationProof({
        status: "blocked",
        passed: false,
        blockers: ["No captured worker patch record found for the latest code-worker evidence."]
      })
    });

    expect(readiness.proofStatus).toBe("blocked");
    expect(readiness.blockers).toEqual(["No captured worker patch record found for the latest code-worker evidence."]);
    expect(readiness.gates).toMatchObject({
      patchIntegrationRequired: true,
      patchIntegrationStatus: "blocked",
      patchIntegrationPassed: false,
      patchLifecycleRequired: true,
      patchIntegration: expect.objectContaining({
        status: "blocked",
        passed: false
      })
    });
  });

  it("marks continuity gaps as attention-required when proof is not fully blocked", () => {
    const readiness = codeWorkerPrototypeProofReadiness({
      readinessStatus: "needs_eval",
      latestEval: undefined,
      mailbox: mailboxSnapshot({ pendingCount: 0 }),
      latestSession: interactiveSession({ unresolvedWorkerAsks: 0 }),
      requireReplSession: false,
      requirePatchIntegration: false,
      requirePatchLifecycle: false,
      patchIntegration: patchIntegrationProof({ status: "not_required", passed: true })
    });

    expect(readiness.proofStatus).toBe("attention_required");
    expect(readiness.blockers).toEqual(["Latest interactive code-worker session has not been evaluated."]);
    expect(readiness.gates).toMatchObject({
      hasInteractiveSession: true,
      hasEval: false
    });
  });
});

function patchIntegrationProof(input: {
  readonly status: CodeWorkerPatchIntegrationProof["status"];
  readonly passed: boolean;
  readonly blockers?: readonly string[];
}): CodeWorkerPatchIntegrationProof {
  return {
    required: input.status !== "not_required",
    lifecycleRequired: false,
    status: input.status,
    passed: input.passed,
    patchCaptures: 0,
    capturedPatchRecordRefs: [],
    patchPolicyEvals: 0,
    patchPolicyRecordRefs: [],
    patchPolicyPassed: false,
    codeReviewReceipts: 0,
    codeReviewRecordRefs: [],
    reviewApproved: false,
    mergeReceipts: 0,
    mergeRecordRefs: [],
    mergeAcceptedPatch: false,
    restCycleConsolidations: 0,
    restCycleReady: false,
    patchReleaseGates: 0,
    patchReleaseGateConsolidated: false,
    restCycleRecordRefs: [],
    patchReleaseGateRecordRefs: [],
    evidenceRefs: [],
    blockers: input.blockers ?? []
  };
}

function interactiveSession(input: {
  readonly unresolvedWorkerAsks: number;
}): OmegaInteractiveWorkerSession {
  return {
    status: "ready",
    metrics: {
      unresolvedWorkerAsks: input.unresolvedWorkerAsks,
      evidenceCoverageRate: 1
    },
    turns: []
  } as unknown as OmegaInteractiveWorkerSession;
}

function evalArtifact(status: OmegaInteractiveWorkerSessionEval["status"]): OmegaInteractiveWorkerSessionEval {
  return {
    status,
    score: status === "passed" ? 1 : 0,
    findings: []
  } as unknown as OmegaInteractiveWorkerSessionEval;
}

function mailboxSnapshot(input: {
  readonly pendingCount: number;
}): AgentMailboxSnapshot {
  return {
    summary: {
      pendingCount: input.pendingCount,
      deliveryCount: input.pendingCount,
      acknowledgedCount: 0
    }
  } as unknown as AgentMailboxSnapshot;
}
