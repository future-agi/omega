import { describe, expect, it } from "vitest";
import {
  OMEGA_CODE_WORKER_PATCH_RELEASE_GATE_PROTOCOL,
  OmegaCodeWorkerPatchReleaseGateTransitionError,
  enqueueCodeWorkerPatchMerge,
  enqueueCodeWorkerPatchReview,
  isOmegaCodeWorkerPatchReleaseGate,
  omegaCodeWorkerPatchReleaseGateToJson,
  openCodeWorkerPatchReleaseGate,
  parseOmegaCodeWorkerPatchReleaseGate,
  recordCodeWorkerPatchConsolidation,
  recordCodeWorkerPatchMerge,
  recordCodeWorkerPatchReviewOutcome,
  summarizeOmegaCodeWorkerPatchReleaseGate
} from "./code-worker-patch-release-gate.js";
import { agentReleaseDelegatedWorkArtifactToEvidence } from "./releases.js";
import { createOmegaWorkerPatchCapture } from "./worker-patch-capture.js";

describe("omega-code-worker-patch-release-gate/v0", () => {
  it("tracks a captured patch through review, merge, and rest-cycle consolidation", () => {
    const patch = createOmegaWorkerPatchCapture({
      captureId: "release-gate-patch",
      createdAt: "2026-06-05T09:00:00.000Z",
      sessionId: "release-gate-session",
      planId: "release-gate-plan",
      workItemId: "release-gate-item",
      files: [{ path: "src/agent.ts", changeKind: "modified", insertions: 8, deletions: 2 }],
      evidenceRefs: ["proof:patch"]
    });

    let gate = openCodeWorkerPatchReleaseGate({
      gateId: "release-gate-under-test",
      openedAt: "2026-06-05T09:01:00.000Z",
      patch,
      policy: { reviewRequired: true, mergeRequired: true, restCycleRequired: true },
      evidenceRefs: ["proof:policy"]
    });
    gate = enqueueCodeWorkerPatchReview(gate, {
      at: "2026-06-05T09:02:00.000Z",
      actorRef: "omega://agents/reviewer",
      evidenceRefs: ["proof:review-queued"]
    });
    gate = recordCodeWorkerPatchReviewOutcome(gate, {
      at: "2026-06-05T09:03:00.000Z",
      approved: true,
      receiptRef: "omega://delegated-work-artifact-records/review-1",
      evidenceRefs: ["proof:review-approved"]
    });
    gate = enqueueCodeWorkerPatchMerge(gate, {
      at: "2026-06-05T09:04:00.000Z",
      actorRef: "omega://agents/integrator"
    });
    gate = recordCodeWorkerPatchMerge(gate, {
      at: "2026-06-05T09:05:00.000Z",
      receiptRef: "omega://delegated-work-artifact-records/merge-1",
      evidenceRefs: ["proof:merged"]
    });
    gate = recordCodeWorkerPatchConsolidation(gate, {
      at: "2026-06-05T09:06:00.000Z",
      receiptRef: "omega://delegated-work-artifact-records/rest-1",
      evidenceRefs: ["proof:rest-cycle"]
    });

    expect(gate.protocol).toBe(OMEGA_CODE_WORKER_PATCH_RELEASE_GATE_PROTOCOL);
    expect(gate.stage).toBe("consolidated");
    expect(gate.status).toBe("consolidated");
    expect(gate.requiredStages).toEqual(["reviewed", "merged", "consolidated"]);
    expect(gate.history.map((entry) => entry.kind)).toEqual([
      "enqueue_review",
      "record_review",
      "enqueue_merge",
      "record_merge",
      "record_consolidation"
    ]);
    expect(gate.patchRef).toBe("omega://worker-patch-captures/release-gate-patch");
    expect(gate.planId).toBe("release-gate-plan");
    expect(gate.workItemId).toBe("release-gate-item");
    expect(gate.sessionId).toBe("release-gate-session");
    expect(gate.evidenceRefs).toEqual(expect.arrayContaining([
      "proof:policy",
      "proof:review-approved",
      "proof:merged",
      "proof:rest-cycle"
    ]));
    expect(summarizeOmegaCodeWorkerPatchReleaseGate(gate)).toMatchObject({
      gateId: "release-gate-under-test",
      stage: "consolidated",
      transitions: 5,
      consolidated: true,
      rejected: false
    });
    expect(agentReleaseDelegatedWorkArtifactToEvidence(gate)).toMatchObject({
      id: "delegated_work_artifact_release-gate-under-test",
      status: "passed",
      passed: true,
      score: 1,
      metadata: expect.objectContaining({
        artifactKind: "code_worker_patch_release_gate",
        status: "consolidated",
        gateId: "release-gate-under-test"
      })
    });
  });

  it("blocks consolidation until required review and merge stages have evidence", () => {
    const gate = openCodeWorkerPatchReleaseGate({
      openedAt: "2026-06-05T10:00:00.000Z",
      patchRef: "omega://worker-patch-captures/missing-required-stage",
      policy: { reviewRequired: true, mergeRequired: true, restCycleRequired: true }
    });

    expect(() => recordCodeWorkerPatchConsolidation(gate, {
      at: "2026-06-05T10:01:00.000Z"
    })).toThrow(/required stage\(s\) not satisfied: reviewed, merged/);

    const mergedWithoutReview = recordCodeWorkerPatchMerge(gate, {
      at: "2026-06-05T10:02:00.000Z",
      receiptRef: "omega://delegated-work-artifact-records/merge-without-review"
    });

    expect(() => recordCodeWorkerPatchConsolidation(mergedWithoutReview, {
      at: "2026-06-05T10:03:00.000Z"
    })).toThrow(/required stage\(s\) not satisfied: reviewed/);
  });

  it("rejects failed review outcomes and prevents terminal-stage mutation", () => {
    const gate = openCodeWorkerPatchReleaseGate({
      openedAt: "2026-06-05T11:00:00.000Z",
      patchRef: "omega://worker-patch-captures/rejected-review",
      policy: { reviewRequired: true, mergeRequired: true, restCycleRequired: false }
    });

    const rejected = recordCodeWorkerPatchReviewOutcome(gate, {
      at: "2026-06-05T11:01:00.000Z",
      approved: false,
      receiptRef: "omega://delegated-work-artifact-records/review-rejected",
      note: "blocking review finding"
    });

    expect(rejected.stage).toBe("rejected");
    expect(rejected.blockedReason).toBe("blocking review finding");
    expect(() => enqueueCodeWorkerPatchMerge(rejected)).toThrow(OmegaCodeWorkerPatchReleaseGateTransitionError);
  });

  it("round-trips through json, parser, guard, and deterministic fingerprints", () => {
    const input = {
      openedAt: "2026-06-05T12:00:00.000Z",
      patchRef: "omega://worker-patch-captures/deterministic",
      policy: { reviewRequired: false, mergeRequired: false, restCycleRequired: false }
    };
    const first = openCodeWorkerPatchReleaseGate(input);
    const second = openCodeWorkerPatchReleaseGate(input);
    const json = omegaCodeWorkerPatchReleaseGateToJson(first);

    expect(first.fingerprint).toBe(second.fingerprint);
    expect(first.gateId).toBe(second.gateId);
    expect(isOmegaCodeWorkerPatchReleaseGate(json)).toBe(true);
    expect(parseOmegaCodeWorkerPatchReleaseGate(json)).toEqual(first);
    expect(() => parseOmegaCodeWorkerPatchReleaseGate({ protocol: "nope" })).toThrow(/patch-release-gate/);
  });
});
