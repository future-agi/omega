import { describe, expect, it } from "vitest";
import { InMemoryLearningArtifactReviewStore, InMemoryLearningSkillStore, SkillRegistry, applyLearningArtifactReviewById } from "./index.js";

// A learned skill's own sandbox policy is parsed field by field (learning.ts), so a field that parse drops
// is lost without a word. containerWorkspaceRoot is the docker-only field for where the workspace is mounted.
describe("learned-skill sandbox policy", () => {
  it("a docker policy keeps its containerWorkspaceRoot through the promotion review and the stored skill", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const skillStore = new InMemoryLearningSkillStore();
    const skillRegistry = new SkillRegistry();
    const docker = { mode: "docker", image: "img:1", root: ".omega/learned-skills/mounted", containerWorkspaceRoot: "/app", network: "none" } as const;
    const review = await reviewStore.enqueue({
      sourceMaterializationId: "mat_generated_skill_mounted",
      planId: "plan_generated_skill_mounted",
      agentId: "agent_generated_skill",
      learningItemId: "learn_generated_skill_mounted",
      itemId: "learn_generated_skill_mounted:skill-candidate",
      planItemKind: "skill_candidate",
      artifactKind: "skill_candidate",
      risk: "high",
      gates: ["source_traced", "eval_or_regression_evidence", "rollback_path_recorded"],
      requiredBeforePromotion: false,
      status: "approved",
      payload: {
        name: "learned.generated.mounted",
        draftInstructions: "Use only the reviewed generated helper inside the declared sandbox.",
        generatedCode: "export function summarize(input: string) { return input.trim(); }",
        sandboxPolicy: docker,
        requiredGates: ["permission_review"],
        generatedSkillReviewed: true,
        generatedCodeReviewed: true,
        sandboxPolicyReviewed: true,
        staticScanPassed: true,
        evalPassed: true,
        rollbackRef: "rollback:learned.generated.mounted:v1"
      },
      evidenceRefs: ["trace:generated-skill", "static-scan:passed", "eval:passed:generated-skill"],
      tags: ["skill", "generated"]
    });

    const applied = await applyLearningArtifactReviewById(reviewStore, review.id, {
      learningSkillStore: skillStore,
      skillRegistry,
      requireSkillPromotionReady: true,
      appliedBy: "skill-owner"
    });

    expect(applied.status).toBe("applied");
    expect(applied.learningSkillPromotion?.hardening.sandboxMaterialization.policy).toMatchObject(docker);
    expect(skillRegistry.get("learned.generated.mounted")?.metadata?.sandboxMaterialization).toMatchObject({ policy: docker });
  });
});
