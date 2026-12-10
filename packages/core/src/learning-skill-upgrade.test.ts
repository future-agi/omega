import { describe, expect, it } from "vitest";
import {
  InMemoryLearningArtifactReviewStore,
  InMemoryLearningSkillStore,
  applyLearningArtifactReview,
  applyLearningArtifactReviewById
} from "./learning.js";
import { SkillRegistry } from "./skills.js";
import type { JsonObject } from "./types.js";

async function approve(store: InMemoryLearningArtifactReviewStore, payload: JsonObject) {
  const review = await store.enqueue({
    sourceMaterializationId: "synthetic-materialization",
    planId: "synthetic-plan",
    agentId: "synthetic-agent",
    learningItemId: "synthetic-lesson",
    itemId: "synthetic-skill-candidate",
    planItemKind: "skill_candidate",
    artifactKind: "skill_candidate",
    risk: "low",
    gates: [],
    requiredBeforePromotion: false,
    payload
  });
  return store.review(review.id, { status: "approved", reviewerId: "synthetic-reviewer" });
}

function registryWithOldInstructions() {
  return new SkillRegistry().register({
    name: "answer.format",
    version: "1.0.0",
    description: "Synthetic answer formatting",
    instructions: "Use the old format"
  });
}

describe("W4-A08-4 approved skill upgrades", () => {
  it.each(["direct", "by ID"] as const)("activates the approved same-name upgrade when applying %s", async (entrypoint) => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const learningSkillStore = new InMemoryLearningSkillStore();
    const skillRegistry = registryWithOldInstructions();
    const approved = await approve(reviewStore, {
      name: "answer.format",
      version: "2.0.0",
      instructions: "Use the new format"
    });
    const options = { reviewStore, learningSkillStore, skillRegistry };
    const result = entrypoint === "direct"
      ? await applyLearningArtifactReview(approved, options)
      : await applyLearningArtifactReviewById(reviewStore, approved.id, options);
    expect(result.status).toBe("applied");
    expect(result.learningSkill?.manifest.version).toBe("2.0.0");
    expect(skillRegistry.get("answer.format")).toEqual(result.learningSkill!.manifest);
    expect(skillRegistry.instructions(["answer.format"])).toBe("Use the new format");
    expect((await reviewStore.get(approved.id))?.status).toBe("applied");
    expect(await learningSkillStore.list()).toHaveLength(1);
    expect(skillRegistry.list()).toHaveLength(1);

    const retried = await applyLearningArtifactReview(approved, options);
    expect(retried).toMatchObject({ status: "skipped", reason: "review_already_applied" });
    expect(await learningSkillStore.list()).toHaveLength(1);
    expect(skillRegistry.instructions(["answer.format"])).toBe("Use the new format");
  });

  it("activates approved changed instructions even when the version label is unchanged", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const learningSkillStore = new InMemoryLearningSkillStore();
    const skillRegistry = registryWithOldInstructions();
    const approved = await approve(reviewStore, {
      name: "answer.format",
      version: "1.0.0",
      instructions: "Use the reviewed correction"
    });
    const result = await applyLearningArtifactReview(approved, { reviewStore, learningSkillStore, skillRegistry });
    expect(result.status).toBe("applied");
    expect(skillRegistry.instructions(["answer.format"])).toBe("Use the reviewed correction");
  });

  it("still registers a new skill name", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const learningSkillStore = new InMemoryLearningSkillStore();
    const skillRegistry = new SkillRegistry();
    const approved = await approve(reviewStore, { name: "answer.format", instructions: "Use the new format" });
    const result = await applyLearningArtifactReview(approved, { reviewStore, learningSkillStore, skillRegistry });
    expect(result.status).toBe("applied");
    expect(skillRegistry.get("answer.format")).toEqual(result.learningSkill!.manifest);
  });

  it("leaves the existing runtime skill intact when the executable upgrade is gated", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const learningSkillStore = new InMemoryLearningSkillStore();
    const skillRegistry = registryWithOldInstructions();
    const oldManifest = skillRegistry.get("answer.format");
    const approved = await approve(reviewStore, {
      name: "answer.format",
      version: "2.0.0",
      instructions: "Use the new format",
      generated: true,
      generatedCode: "return 7;"
    });
    const result = await applyLearningArtifactReview(approved, { reviewStore, learningSkillStore, skillRegistry });
    expect(result).toMatchObject({ status: "skipped", reason: "generated_learning_skill_hardening_required" });
    expect(skillRegistry.get("answer.format")).toBe(oldManifest);
    expect(skillRegistry.instructions(["answer.format"])).toBe("Use the old format");
    expect(await learningSkillStore.list()).toEqual([]);
    expect((await reviewStore.get(approved.id))?.status).toBe("approved");
  });
});
