import { describe, expect, it } from "vitest";
import { InMemoryEvalRegistry } from "./eval-registry.js";
import {
  ContinualLearningEngine,
  InMemoryLearningArtifactReviewStore,
  InMemoryLearningStore,
  applyLearningArtifactReviewById,
  createLearningArtifactPlan,
  materializeLearningArtifactPlan,
  queueLearningArtifactReviews
} from "./learning.js";
import { InMemoryRegressionPackStore } from "./regression-packs.js";
import type { AgentSpec } from "./types.js";

const agentSpec: AgentSpec = {
  id: "agent-draft-review",
  name: "Draft review",
  instructions: "Learn from feedback.",
  model: "echo:test"
} as AgentSpec;

async function makePlan() {
  const engine = new ContinualLearningEngine({
    store: new InMemoryLearningStore(),
    writeMemory: async (input) => ({ ...input, id: "mem-1", createdAt: "t", updatedAt: "t" })
  });
  const item = await engine.captureSignal(agentSpec, {
    kind: "procedure",
    content: "Always run the migration dry-run first.",
    confidence: 0.95,
    source: "human_feedback"
  } as never);
  return createLearningArtifactPlan(agentSpec, item!, {
    workflowId: "release-review-workflow",
    releaseId: "release_1",
    input: "Run the migration dry-run.",
    includeOptionalArtifacts: true
  });
}

const EVAL_KINDS = ["agent_eval_case", "workflow_eval_case", "regression_pack_seed"] as const;

describe("learning eval and regression drafts need review", () => {
  it("drafts eval suites, workflow eval suites and regression packs instead of saving them", async () => {
    const plan = await makePlan();
    const evalRegistry = new InMemoryEvalRegistry();
    const regressionPackStore = new InMemoryRegressionPackStore();
    const materialization = await materializeLearningArtifactPlan(plan, {
      evalRegistry,
      regressionPackStore,
      selectedKinds: [...EVAL_KINDS]
    });

    expect(materialization.records.map((record) => [record.artifactKind, record.status, record.reason])).toEqual([
      ["eval_suite", "drafted", "review_required"],
      ["workflow_eval_suite", "drafted", "review_required"],
      ["regression_pack", "drafted", "review_required"]
    ]);
    expect(await evalRegistry.listSuites()).toHaveLength(0);
    expect(await evalRegistry.listWorkflowSuites()).toHaveLength(0);
    expect(await regressionPackStore.list()).toHaveLength(0);
  });

  it("uses a draft only after its review is approved and applied", async () => {
    const plan = await makePlan();
    const evalRegistry = new InMemoryEvalRegistry();
    const regressionPackStore = new InMemoryRegressionPackStore();
    const materialization = await materializeLearningArtifactPlan(plan, {
      evalRegistry,
      regressionPackStore,
      selectedKinds: [...EVAL_KINDS],
      releaseId: "release_1"
    });
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const reviews = await queueLearningArtifactReviews(materialization, reviewStore);
    expect(reviews).toHaveLength(3);

    // Pending: apply refuses, nothing is saved.
    await expect(applyLearningArtifactReviewById(reviewStore, reviews[0]!.id, { evalRegistry })).rejects.toThrow(/must be approved/);
    expect(await evalRegistry.listSuites()).toHaveLength(0);

    for (const review of reviews) {
      await reviewStore.review(review.id, { status: "approved", reviewerId: "qa-lead" });
    }
    const applied = [];
    for (const review of reviews) {
      applied.push(await applyLearningArtifactReviewById(reviewStore, review.id, { evalRegistry, regressionPackStore, appliedBy: "qa-lead" }));
    }
    expect(applied.map((result) => result.status)).toEqual(["applied", "applied", "applied"]);

    const suites = await evalRegistry.listSuites({ tag: "learning-artifact" });
    expect(suites).toHaveLength(1);
    expect(suites[0]!.tags).toEqual(expect.arrayContaining(["learning", "learning-artifact"]));
    expect(suites[0]!.metadata).toMatchObject({ planId: plan.id, planItemKind: "agent_eval_case" });
    expect(await evalRegistry.listWorkflowSuites({ tag: "workflow" })).toHaveLength(1);
    const packs = await regressionPackStore.list({ releaseId: "release_1" });
    expect(packs.length).toBeGreaterThan(0);
    expect(packs.every((pack) => pack.status === "reviewed" && pack.reviewerId === "qa-lead")).toBe(true);
  });

  it("drafts without a registry, skips an approved draft applied without one, and never saves a rejected one", async () => {
    const plan = await makePlan();
    const withoutRegistry = await materializeLearningArtifactPlan(plan, { selectedKinds: ["agent_eval_case"] });
    expect(withoutRegistry.records[0]).toMatchObject({ status: "drafted", reason: "review_required" });
    const unsaved = await materializeLearningArtifactPlan(plan, { selectedKinds: ["agent_eval_case"], saveWithoutReview: true });
    expect(unsaved.records[0]).toMatchObject({ status: "skipped", reason: "eval_registry_required" });

    const evalRegistry = new InMemoryEvalRegistry();
    const drafted = await materializeLearningArtifactPlan(plan, { evalRegistry, selectedKinds: ["agent_eval_case"] });
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const [review] = await queueLearningArtifactReviews(drafted, reviewStore);
    await reviewStore.review(review!.id, { status: "approved", reviewerId: "qa-lead" });
    const noRegistry = await applyLearningArtifactReviewById(reviewStore, review!.id, {});
    expect(noRegistry).toMatchObject({ status: "skipped", reason: "eval_registry_required" });

    const [second] = await queueLearningArtifactReviews(
      await materializeLearningArtifactPlan(plan, { evalRegistry, selectedKinds: ["agent_eval_case"] }),
      reviewStore,
      { selectedItemIds: [review!.itemId], metadata: { again: true } }
    );
    await reviewStore.review(second!.id, { status: "rejected", reviewerId: "qa-lead" });
    await expect(applyLearningArtifactReviewById(reviewStore, second!.id, { evalRegistry })).rejects.toThrow(/rejected in the store/);
    expect(await evalRegistry.listSuites()).toHaveLength(0);
  });

  it("saveWithoutReview keeps the earlier behaviour of saving at once", async () => {
    const plan = await makePlan();
    const evalRegistry = new InMemoryEvalRegistry();
    const regressionPackStore = new InMemoryRegressionPackStore();
    const materialization = await materializeLearningArtifactPlan(plan, {
      evalRegistry,
      regressionPackStore,
      selectedKinds: [...EVAL_KINDS],
      saveWithoutReview: true
    });
    expect(materialization.records.every((record) => record.status === "saved")).toBe(true);
    expect(await evalRegistry.listSuites()).toHaveLength(1);
    expect(await evalRegistry.listWorkflowSuites()).toHaveLength(1);
    expect((await regressionPackStore.list()).every((pack) => pack.status === "candidate")).toBe(true);
  });
});
