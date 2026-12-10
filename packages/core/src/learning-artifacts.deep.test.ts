// The artifact path of the learning loop: plan -> materialize -> queue for review -> approve -> apply.
// Each step is checked for what it refuses, not only for what it produces.
import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  InMemoryLearningArtifactReviewStore,
  InMemoryLearningReleaseChecklistStore,
  InMemoryLearningRunbookStore,
  InMemoryLearningStore,
  applyLearningArtifactReview,
  assertLearningArtifactMaterialization,
  assertLearningArtifactPlan,
  createLearningArtifactPlan,
  learningArtifactMaterializationToJson,
  learningArtifactPlanToJson,
  materializeLearningArtifactPlan,
  parseLearningArtifactMaterialization,
  parseLearningArtifactPlan,
  queueLearningArtifactReviews
} from "./learning.js";
import type { AgentSpec, LearningItem, LearningSignal } from "./types.js";

const agent = { id: "a", name: "a", instructions: "x", model: "echo:t", learning: { mode: "candidate" } } as AgentSpec;
const engine = new ContinualLearningEngine({ store: new InMemoryLearningStore(), writeMemory: async () => undefined });
const item = async (over: Partial<LearningSignal> = {}): Promise<LearningItem> => (await engine.captureSignal(agent, { kind: "fact", content: "a lesson", confidence: 0.9, ...over }))!;

describe("plan risk and gates", () => {
  it("risk follows the kind of lesson: fact is low, procedure/correction/tool failure medium, safety or a policy tag high", async () => {
    const risk = async (over: Partial<LearningSignal>) => createLearningArtifactPlan(agent, await item(over)).risk;
    expect(await risk({ kind: "fact" })).toBe("low");
    for (const kind of ["user_correction", "tool_failure"] as const) expect(await risk({ kind }), kind).toBe("medium");
    // A procedure is held for review by the default policy, and a held lesson is high risk.
    expect(await risk({ kind: "procedure" })).toBe("high");
    expect(await risk({ kind: "safety" })).toBe("high");
    expect(await risk({ kind: "fact", tags: ["policy"] })).toBe("high");
    expect(await risk({ kind: "fact", tags: ["approval"] })).toBe("high");
    expect(await risk({ kind: "fact", metadata: { noPromote: true, reviewRequired: true } })).toBe("high");
  });

  it("a low-risk plan needs no review gate; a riskier one requires human review and regression evidence; every plan records a rollback path", async () => {
    const low = createLearningArtifactPlan(agent, await item());
    const high = createLearningArtifactPlan(agent, await item({ kind: "safety" }));
    expect(low.gates).not.toContain("human_or_peer_review");
    expect(high.gates).toEqual(expect.arrayContaining(["human_or_peer_review", "eval_or_regression_evidence"]));
    for (const p of [low, high]) expect(p.gates).toContain("rollback_path_recorded");
  });

  it("a plan always carries a memory promotion that names the item's content, agent and scope; its ids derive from the item id", async () => {
    const i = await item({ content: "deploys need the --release flag" });
    const plan = createLearningArtifactPlan(agent, i);
    const memory = plan.items.find((x) => x.kind === "memory_promotion")!;
    expect(memory.id).toBe(`${i.id}:memory`);
    expect(memory.payload).toMatchObject({ agentId: "a", scope: "agent", content: "deploys need the --release flag" });
    expect(plan.items.every((x) => x.id.startsWith(i.id))).toBe(true);
  });

  it("the same item gives the same plan items (ids, kinds, payloads) every time", async () => {
    const i = await item({ kind: "procedure" });
    const strip = (p: ReturnType<typeof createLearningArtifactPlan>) => p.items.map((x) => [x.id, x.kind, JSON.stringify(x.payload)]);
    expect(strip(createLearningArtifactPlan(agent, i))).toEqual(strip(createLearningArtifactPlan(agent, i)));
  });
});

describe("plan and materialization validation", () => {
  it("a plan survives a JSON round trip and parse hands back an equal plan", async () => {
    const plan = createLearningArtifactPlan(agent, await item({ kind: "procedure" }));
    expect(parseLearningArtifactPlan(JSON.parse(JSON.stringify(learningArtifactPlanToJson(plan))))).toEqual(JSON.parse(JSON.stringify(plan)));
  });

  it("assertLearningArtifactPlan names the first thing wrong, for every kind of malformed input", async () => {
    const good = JSON.parse(JSON.stringify(createLearningArtifactPlan(agent, await item())));
    const cases: Array<[unknown, RegExp]> = [
      [null, /must be an object/], [[], /must be an object/], ["plan", /must be an object/],
      [{ ...good, id: "" }, /non-empty id/], [{ ...good, id: 5 }, /non-empty id/],
      [{ ...good, agentId: undefined }, /agentId/], [{ ...good, learningItemId: "" }, /learningItemId/],
      [{ ...good, risk: "extreme" }, /risk/], [{ ...good, gates: ["ok", 3] }, /gates/], [{ ...good, gates: "ok" }, /gates/],
      [{ ...good, items: [] }, /at least one item/], [{ ...good, items: "x" }, /at least one item/],
      [{ ...good, items: [null] }, /./], [{ ...good, items: [{ ...good.items[0], kind: "format_disk" }] }, /./],
      [{ ...good, items: [{ ...good.items[0], payload: "str" }] }, /./]
    ];
    for (const [bad, message] of cases) expect(() => assertLearningArtifactPlan(bad), JSON.stringify(bad)?.slice(0, 60)).toThrow(message);
    expect(() => assertLearningArtifactPlan(good)).not.toThrow();
  });

  it("materialize refuses a malformed plan before touching any store", async () => {
    const touched: string[] = [];
    const store = { save: async () => { touched.push("save"); throw new Error("must not run"); } };
    await expect(materializeLearningArtifactPlan({ id: "p" } as never, { runbookStore: store as never })).rejects.toThrow();
    expect(touched).toEqual([]);
  });

  it("a materialization round-trips, and assert rejects missing records or a bad risk", async () => {
    const plan = createLearningArtifactPlan(agent, await item());
    const m = await materializeLearningArtifactPlan(plan, { selectedKinds: ["memory_promotion"] });
    expect(parseLearningArtifactMaterialization(learningArtifactMaterializationToJson(m))).toEqual(JSON.parse(JSON.stringify(m)));
    expect(() => assertLearningArtifactMaterialization({ ...m, records: undefined })).toThrow(/records/);
    expect(() => assertLearningArtifactMaterialization({ ...m, risk: "none" })).toThrow(/risk/);
    expect(() => assertLearningArtifactMaterialization({ ...m, planId: "" })).toThrow(/planId/);
    expect(() => assertLearningArtifactMaterialization(null)).toThrow();
  });

  it("selectedKinds limits what is materialized; a kind whose store is absent is skipped with a named reason, never dropped", async () => {
    const plan = createLearningArtifactPlan(agent, await item({ kind: "procedure" }));
    const all = await materializeLearningArtifactPlan(plan, {});
    const only = await materializeLearningArtifactPlan(plan, { selectedKinds: ["regression_pack_seed"] });
    expect(only.records.every((r) => r.planItemKind === "regression_pack_seed")).toBe(true);
    expect(all.records.length).toBeGreaterThan(only.records.length);
    const skipped = only.records.filter((r) => r.status === "skipped");
    for (const r of skipped) expect(r.reason).toMatch(/_required$/);
  });
});

describe("review queue and apply", () => {
  async function queued(kind: LearningSignal["kind"] = "procedure") {
    const plan = createLearningArtifactPlan(agent, await item({ kind, content: `how to ${kind}` }));
    const reviews = new InMemoryLearningArtifactReviewStore();
    const m = await materializeLearningArtifactPlan(plan, {});
    const records = await queueLearningArtifactReviews(m, reviews);
    return { plan, reviews, m, records };
  }

  it("queuing twice is idempotent: the same pending reviews come back and nothing is duplicated", async () => {
    const { reviews, m, records } = await queued();
    const again = await queueLearningArtifactReviews(m, reviews);
    expect(again.map((r) => r.id)).toEqual(records.map((r) => r.id));
    expect(await reviews.list()).toHaveLength(records.length);
  });

  it("selectedItemIds queues only those; every queued review starts pending", async () => {
    const { plan, m } = await queued();
    const reviews = new InMemoryLearningArtifactReviewStore();
    const first = plan.items[0]!.id;
    const some = await queueLearningArtifactReviews(m, reviews, { selectedItemIds: [first] });
    expect(some.every((r) => r.itemId === first && r.status === "pending")).toBe(true);
  });

  it("apply refuses a review that is pending or rejected, and does not touch a store", async () => {
    const { reviews, records } = await queued();
    const runbook = records.find((r) => r.artifactKind === "runbook_entry");
    const target = runbook ?? records[0]!;
    const runbookStore = new InMemoryLearningRunbookStore();
    await expect(applyLearningArtifactReview(target, { runbookStore })).rejects.toThrow(/must be approved/);
    const rejected = await reviews.review(target.id, { status: "rejected", reviewerId: "r" });
    await expect(applyLearningArtifactReview(rejected, { runbookStore })).rejects.toThrow(/must be approved/);
    expect(await runbookStore.list()).toEqual([]);
  });

  it("approve then apply writes exactly one runbook entry; a second apply, even of a stale copy, adds none", async () => {
    const { reviews, records } = await queued();
    const rb = records.find((r) => r.artifactKind === "runbook_entry");
    expect(rb, "a procedure plan carries a runbook entry").toBeDefined();
    if (rb === undefined) return;
    const approved = await reviews.review(rb.id, { status: "approved", reviewerId: "r" });
    const runbookStore = new InMemoryLearningRunbookStore();
    const first = await applyLearningArtifactReview(approved, { reviewStore: reviews, runbookStore });
    expect(first.status).toBe("applied");
    const second = await applyLearningArtifactReview(approved, { reviewStore: reviews, runbookStore });
    expect(await runbookStore.list()).toHaveLength(1);
    expect(second).toMatchObject({ status: "skipped", reason: "review_already_applied" });
    expect((await reviews.get(rb.id))?.status).toBe("applied");
  });

  it("a stale approved copy never overrides a later rejection in the store: refused, nothing written", async () => {
    const { reviews, records } = await queued();
    const rb = records.find((r) => r.artifactKind === "runbook_entry") ?? records[0]!;
    const staleApproved = await reviews.review(rb.id, { status: "approved", reviewerId: "r" });
    await reviews.review(rb.id, { status: "rejected", reviewerId: "r2" });
    const runbookStore = new InMemoryLearningRunbookStore();
    await expect(applyLearningArtifactReview(staleApproved, { reviewStore: reviews, runbookStore })).rejects.toThrow(/rejected in the store; it must be approved before apply/);
    expect(await runbookStore.list()).toEqual([]);
    expect((await reviews.get(rb.id))?.status).toBe("rejected");
  });

  it("an applied review cannot be re-opened by a later review call", async () => {
    const { reviews, records } = await queued();
    const rb = records.find((r) => r.artifactKind === "runbook_entry") ?? records[0]!;
    await reviews.review(rb.id, { status: "approved", reviewerId: "r" });
    const approved = (await reviews.get(rb.id))!;
    const store = new InMemoryLearningRunbookStore();
    const checklist = new InMemoryLearningReleaseChecklistStore();
    const applied = await applyLearningArtifactReview(approved, { reviewStore: reviews, runbookStore: store, releaseChecklistStore: checklist });
    expect(applied.status).toBe("applied");
    await expect(reviews.review(rb.id, { status: "pending", reviewerId: "x" })).rejects.toThrow(/already applied/);
    expect((await reviews.get(rb.id))?.status).toBe("applied");
  });

  it("reviewing an unknown id fails with the id in the message; an invalid status is refused", async () => {
    const reviews = new InMemoryLearningArtifactReviewStore();
    await expect(reviews.review("ghost", { status: "approved", reviewerId: "r" })).rejects.toThrow(/ghost/);
    const { reviews: r2, records } = await queued();
    await expect(r2.review(records[0]!.id, { status: "maybe" as never, reviewerId: "r" })).rejects.toThrow();
  });
});
