import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { maybeCaptureCodeWorkerProofLearningFeedback } from "./code-worker-proof-learning-feedback.js";

describe("code-worker proof learning feedback", () => {
  it("returns undefined when learning capture is not requested", async () => {
    await expect(maybeCaptureCodeWorkerProofLearningFeedback({
      args: [],
      baseDir: "/workspace",
      sessionId: "session-1",
      generatedAt: "2026-06-05T00:00:00.000Z",
      proofStatus: "passed",
      readinessStatus: "ready",
      proofJson: { proofId: "proof-1", evidenceRefs: [] },
      blockers: [],
      evidenceRefs: []
    })).resolves.toBeUndefined();
  });

  it("writes skipped feedback for already-passed proof packets", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "omega-proof-learning-skip-"));
    const learningOut = path.join(tmp, "learning-feedback.json");
    const artifactPlanOut = path.join(tmp, "artifact-plans.json");

    const packet = await maybeCaptureCodeWorkerProofLearningFeedback({
      args: [
        "--learning-out",
        learningOut,
        "--learning-artifact-plan-out",
        artifactPlanOut,
        "--learning-store",
        path.join(tmp, "learning-store.json")
      ],
      baseDir: tmp,
      sessionId: "session-1",
      generatedAt: "2026-06-05T00:00:00.000Z",
      proofStatus: "passed",
      readinessStatus: "ready",
      proofJson: { proofId: "proof-1", evidenceRefs: ["proof-ref"] },
      prototypeReadinessJson: { ready: true, status: "ready", blockers: [] },
      blockers: [],
      evidenceRefs: []
    });

    expect(packet).toMatchObject({
      protocol: "omega-code-worker-proof-learning-feedback/v0",
      status: "skipped",
      reason: "code_worker_proof_passed",
      summary: { experiences: 0, items: 0, artifactPlans: 0 }
    });
    expect(JSON.parse(await readFile(learningOut, "utf8"))).toMatchObject({ status: "skipped" });
    expect(JSON.parse(await readFile(artifactPlanOut, "utf8"))).toEqual({ artifactPlans: [] });
  });

  it("captures blocked proof feedback with reviewable artifact plans", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "omega-proof-learning-capture-"));
    const learningOut = path.join(tmp, "learning-feedback.json");
    const artifactPlanOut = path.join(tmp, "artifact-plans.json");

    const packet = await maybeCaptureCodeWorkerProofLearningFeedback({
      args: [
        "--capture-learning",
        "--learning-store",
        path.join(tmp, "learning-store.json"),
        "--learning-out",
        learningOut,
        "--learning-artifact-plan-out",
        artifactPlanOut,
        "--release-id",
        "release-1",
        "--owner-id",
        "owner-1",
        "--learning-tag",
        "strict-proof"
      ],
      baseDir: tmp,
      sessionId: "session-1",
      generatedAt: "2026-06-05T00:00:00.000Z",
      proofStatus: "blocked",
      readinessStatus: "ready",
      proofJson: { proofId: "proof-1", evidenceRefs: ["proof-ref"] },
      prototypeReadinessJson: {
        ready: false,
        status: "blocked",
        blockers: ["Patch integration missing."],
        evidenceRefs: ["readiness-ref"]
      },
      blockers: ["Patch integration missing."],
      evidenceRefs: ["session-ref"]
    });

    expect(packet).toMatchObject({
      protocol: "omega-code-worker-proof-learning-feedback/v0",
      status: "captured",
      sourceRunId: "proof-1",
      sessionId: "session-1",
      summary: expect.objectContaining({
        experiences: 1,
        items: 1,
        artifactPlans: 1,
        reviewRequired: true,
        artifactKinds: expect.arrayContaining(["regression_pack_seed", "runbook_entry", "release_checklist_item"])
      }),
      experiences: [
        expect.objectContaining({
          outcome: "failed",
          evidenceRefs: ["session-ref", "proof-ref", "readiness-ref"],
          tags: expect.arrayContaining(["code-worker-proof", "release", "strict-proof"]),
          metadata: expect.objectContaining({
            sourceProofId: "proof-1",
            releaseId: "release-1",
            ownerId: "owner-1",
            reviewRequired: true
          })
        })
      ],
      items: [
        expect.objectContaining({
          status: "candidate",
          metadata: expect.objectContaining({ reviewRequired: true })
        })
      ],
      artifactPlans: [
        expect.objectContaining({
          risk: "high",
          gates: expect.arrayContaining(["evidence_linked", "human_or_peer_review"])
        })
      ]
    });
    expect(JSON.parse(await readFile(learningOut, "utf8"))).toMatchObject({
      status: "captured",
      summary: expect.objectContaining({ items: 1, artifactPlans: 1 })
    });
    expect(JSON.parse(await readFile(artifactPlanOut, "utf8"))).toMatchObject({
      artifactPlans: [expect.objectContaining({ risk: "high" })]
    });
  });
});
