import { describe, expect, it } from "vitest";
import { type OmegaDelegatedWorkArtifactRecord } from "@omega/core";
import {
  codeWorkerPatchIntegrationProofToJson,
  createCodeWorkerPatchIntegrationProofFromRecords,
  delegatedWorkRecordIdFromRef,
  delegatedWorkRecordRef,
  dedupeDelegatedWorkRecords,
  jsonString,
  jsonStringField,
  patchPolicyEvalMatchesPatch,
  patchReleaseGateMatchesPatchRecord,
  recordStringArray,
  restCycleMatchesPatchLifecycle,
  type CodeWorkerPatchIntegrationProof
} from "./code-worker-patch-integration-proof.js";

describe("code-worker patch integration proof helpers", () => {
  it("assembles a passed patch integration proof from patch lifecycle records", () => {
    const patch = delegatedRecord({
      id: "patch-1",
      status: "captured",
      artifact: { sessionId: "session-1" }
    });
    const patchRef = delegatedWorkRecordRef(patch);
    const policy = delegatedRecord({
      id: "policy-1",
      kind: "worker_patch_policy_eval",
      status: "passed",
      artifact: { metadata: { patchRecordId: "patch-1" }, evidenceRefs: [patchRef] }
    });
    const review = delegatedRecord({
      id: "review-1",
      kind: "code_review_receipt",
      status: "approved",
      artifact: { patchRefs: [patchRef] }
    });
    const merge = delegatedRecord({
      id: "merge-1",
      kind: "merge_reconciliation_receipt",
      status: "merged",
      artifact: { acceptedPatchRefs: [patchRef], receiptId: "merge-1" }
    });
    const rest = delegatedRecord({
      id: "rest-1",
      kind: "rest_cycle_consolidation",
      status: "ready",
      artifact: { mergeReceiptIds: ["merge-1"] }
    });
    const gate = delegatedRecord({
      id: "gate-1",
      kind: "code_worker_patch_release_gate",
      status: "consolidated",
      artifact: { metadata: { patchRecordRef: patchRef } }
    });

    const proof = createCodeWorkerPatchIntegrationProofFromRecords({
      required: true,
      requireLifecycle: true,
      patchRecords: [patch],
      patchPolicyRecords: [policy],
      reviewRecords: [review],
      mergeRecords: [merge],
      restRecords: [rest],
      patchReleaseGateRecords: [gate]
    });

    expect(proof).toMatchObject({
      status: "passed",
      passed: true,
      patchCaptures: 1,
      patchPolicyPassed: true,
      reviewApproved: true,
      mergeAcceptedPatch: true,
      restCycleReady: true,
      patchReleaseGateConsolidated: true,
      blockers: []
    });
    expect(proof.capturedPatchRecordRefs).toEqual([patchRef]);
    expect(proof.patchPolicyRecordRefs).toEqual([delegatedWorkRecordRef(policy)]);
    expect(proof.restCycleRecordRefs).toEqual([delegatedWorkRecordRef(rest)]);
    expect(proof.patchReleaseGateRecordRefs).toEqual([delegatedWorkRecordRef(gate)]);
  });

  it("assembles not-required and required missing-patch proof states", () => {
    const optional = createCodeWorkerPatchIntegrationProofFromRecords({
      required: false,
      requireLifecycle: false,
      patchRecords: [],
      patchPolicyRecords: [],
      reviewRecords: [],
      mergeRecords: [],
      restRecords: [],
      patchReleaseGateRecords: []
    });
    const required = createCodeWorkerPatchIntegrationProofFromRecords({
      required: true,
      requireLifecycle: true,
      patchRecords: [],
      patchPolicyRecords: [],
      reviewRecords: [],
      mergeRecords: [],
      restRecords: [],
      patchReleaseGateRecords: []
    });

    expect(optional).toMatchObject({
      status: "not_required",
      passed: true,
      patchCaptures: 0,
      patchPolicyPassed: false
    });
    expect(required).toMatchObject({
      status: "blocked",
      passed: false,
      blockers: ["No captured worker patch record found for the latest code-worker evidence."]
    });
  });

  it("builds delegated-work record refs, parses ids, and dedupes by newest record", () => {
    const older = delegatedRecord({ id: "patch-1", createdAt: "2026-06-05T01:00:00.000Z", status: "captured" });
    const newer = delegatedRecord({ id: "patch-1", createdAt: "2026-06-05T02:00:00.000Z", status: "captured" });
    const other = delegatedRecord({ id: "patch-2", createdAt: "2026-06-05T03:00:00.000Z", status: "captured" });

    expect(delegatedWorkRecordRef(older)).toBe("omega://delegated-work-artifact-records/patch-1");
    expect(delegatedWorkRecordIdFromRef("omega://delegated-work-artifact-records/patch%2Fencoded")).toEqual(["patch/encoded"]);
    expect(delegatedWorkRecordIdFromRef("omega://other/patch-1")).toEqual([]);
    expect(dedupeDelegatedWorkRecords([older, newer, other])).toEqual([other, newer]);
  });

  it("matches patch policy eval records by artifact metadata or evidence refs", () => {
    const patchRef = "omega://delegated-work-artifact-records/patch-1";
    const metadataMatch = delegatedRecord({
      id: "policy-1",
      kind: "worker_patch_policy_eval",
      status: "passed",
      artifact: { metadata: { patchRecordId: "patch-1" }, evidenceRefs: [] }
    });
    const evidenceMatch = delegatedRecord({
      id: "policy-2",
      kind: "worker_patch_policy_eval",
      status: "passed",
      artifact: { evidenceRefs: [patchRef] }
    });
    const miss = delegatedRecord({
      id: "policy-3",
      kind: "worker_patch_policy_eval",
      status: "passed",
      artifact: { metadata: { patchRecordId: "patch-2" }, evidenceRefs: [] }
    });

    expect(patchPolicyEvalMatchesPatch(metadataMatch, patchRef)).toBe(true);
    expect(patchPolicyEvalMatchesPatch(evidenceMatch, patchRef)).toBe(true);
    expect(patchPolicyEvalMatchesPatch(miss, patchRef)).toBe(false);
  });

  it("matches rest-cycle lifecycle receipts by accepted merge id or patch evidence", () => {
    const patchRef = "omega://delegated-work-artifact-records/patch-1";
    const byMerge = delegatedRecord({
      id: "rest-1",
      kind: "rest_cycle_consolidation",
      status: "ready",
      artifact: { mergeReceiptIds: ["merge-1"] }
    });
    const byLearningRef = delegatedRecord({
      id: "rest-2",
      kind: "rest_cycle_consolidation",
      status: "ready",
      artifact: { learningArtifactRefs: [patchRef] }
    });

    expect(restCycleMatchesPatchLifecycle(byMerge, {
      patchRefs: [patchRef],
      acceptedMergeReceiptIds: ["merge-1"]
    })).toBe(true);
    expect(restCycleMatchesPatchLifecycle(byLearningRef, {
      patchRefs: [patchRef],
      acceptedMergeReceiptIds: []
    })).toBe(true);
    expect(restCycleMatchesPatchLifecycle(byMerge, {
      patchRefs: [],
      acceptedMergeReceiptIds: ["merge-1"]
    })).toBe(false);
  });

  it("matches patch release gates by patch id, patch ref, or evidence refs", () => {
    const patchRef = "omega://delegated-work-artifact-records/patch-1";
    const byId = delegatedRecord({
      id: "gate-1",
      kind: "code_worker_patch_release_gate",
      status: "consolidated",
      artifact: { metadata: { patchRecordId: "patch-1" } }
    });
    const byRef = delegatedRecord({
      id: "gate-2",
      kind: "code_worker_patch_release_gate",
      status: "consolidated",
      artifact: { metadata: { patchRecordRef: patchRef } }
    });
    const byEvidence = delegatedRecord({
      id: "gate-3",
      kind: "code_worker_patch_release_gate",
      status: "consolidated",
      artifact: { evidenceRefs: [patchRef] }
    });

    expect(patchReleaseGateMatchesPatchRecord(byId, { patchRecordIds: ["patch-1"], patchRefs: [patchRef] })).toBe(true);
    expect(patchReleaseGateMatchesPatchRecord(byRef, { patchRecordIds: ["patch-1"], patchRefs: [patchRef] })).toBe(true);
    expect(patchReleaseGateMatchesPatchRecord(byEvidence, { patchRecordIds: ["patch-1"], patchRefs: [patchRef] })).toBe(true);
    expect(patchReleaseGateMatchesPatchRecord(byEvidence, { patchRecordIds: [], patchRefs: [patchRef] })).toBe(false);
  });

  it("projects patch integration proof objects into stable JSON", () => {
    const proof: CodeWorkerPatchIntegrationProof = {
      required: true,
      lifecycleRequired: true,
      status: "passed",
      passed: true,
      patchCaptures: 1,
      capturedPatchRecordRefs: ["omega://delegated-work-artifact-records/patch-1"],
      patchPolicyEvals: 1,
      patchPolicyRecordRefs: ["omega://delegated-work-artifact-records/policy-1"],
      patchPolicyPassed: true,
      codeReviewReceipts: 1,
      codeReviewRecordRefs: ["omega://delegated-work-artifact-records/review-1"],
      reviewApproved: true,
      mergeReceipts: 1,
      mergeRecordRefs: ["omega://delegated-work-artifact-records/merge-1"],
      mergeAcceptedPatch: true,
      restCycleConsolidations: 1,
      restCycleReady: true,
      patchReleaseGates: 1,
      patchReleaseGateConsolidated: true,
      restCycleRecordRefs: ["omega://delegated-work-artifact-records/rest-1"],
      patchReleaseGateRecordRefs: ["omega://delegated-work-artifact-records/gate-1"],
      evidenceRefs: ["omega://delegated-work-artifact-records/patch-1"],
      blockers: []
    };

    expect(codeWorkerPatchIntegrationProofToJson(proof)).toMatchObject({
      required: true,
      lifecycleRequired: true,
      status: "passed",
      patchReleaseGateRecordRefs: ["omega://delegated-work-artifact-records/gate-1"],
      blockers: []
    });
  });

  it("reads string and string-array fields defensively", () => {
    expect(jsonString({ receiptId: "merge-1" }, "receiptId")).toBe("merge-1");
    expect(jsonString({ receiptId: "" }, "receiptId")).toBeUndefined();
    expect(jsonStringField({ sessionId: "session-1" }, "sessionId")).toEqual(["session-1"]);
    expect(recordStringArray({ evidenceRefs: ["ref-1", "", 12, "ref-2"] }, "evidenceRefs")).toEqual(["ref-1", "ref-2"]);
  });
});

function delegatedRecord(input: {
  readonly id: string;
  readonly kind?: string;
  readonly status?: string;
  readonly createdAt?: string;
  readonly artifact?: unknown;
}): OmegaDelegatedWorkArtifactRecord {
  const kind = input.kind ?? "worker_patch_capture";
  const status = input.status ?? "captured";
  const createdAt = input.createdAt ?? "2026-06-05T00:00:00.000Z";
  return {
    id: input.id,
    artifactId: `${input.id}-artifact`,
    protocol: "omega-test-artifact/v0",
    kind,
    status,
    createdAt,
    artifactCreatedAt: createdAt,
    fingerprint: `${input.id}-fingerprint`,
    tags: [],
    summary: {},
    artifact: input.artifact ?? { protocol: "omega-test-artifact/v0", kind, status, createdAt }
  } as unknown as OmegaDelegatedWorkArtifactRecord;
}
