import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileLearningArtifactReviewStore,
  InMemoryLearningArtifactReviewStore,
  type LearningArtifactMaterializedKind,
  type LearningArtifactReviewStore,
} from "./learning.js";

const KINDS: readonly LearningArtifactMaterializedKind[] = [
  "memory_promotion",
  "eval_suite",
  "regression_pack",
  "runbook_entry",
];
const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function queueAll(store: LearningArtifactReviewStore): Promise<void> {
  for (const [index, kind] of KINDS.entries()) {
    await store.enqueue({
      sourceMaterializationId: "materialization-1",
      planId: "plan-1",
      agentId: "agent-1",
      learningItemId: "item-1",
      itemId: `plan-item-${index}`,
      planItemKind:
        kind === "eval_suite"
          ? "agent_eval_case"
          : kind === "regression_pack"
            ? "regression_pack_seed"
            : kind,
      artifactKind: kind,
      risk: "low",
      gates: [],
      requiredBeforePromotion: true,
      payload: {},
    });
  }
}

describe("learning reviews queued in the same millisecond", () => {
  // Their ids are random: 20 rounds put a shuffle by id in front of the queue order almost surely (1 - (1/24)^20).
  it.each([
    ["in memory", (): LearningArtifactReviewStore => new InMemoryLearningArtifactReviewStore()],
    [
      "in a file",
      (): LearningArtifactReviewStore => {
        const root = mkdtempSync(path.join(tmpdir(), "omega-review-order-"));
        roots.push(root);
        return new FileLearningArtifactReviewStore(path.join(root, "reviews.json"));
      },
    ],
  ])("list in the order they were queued (%s)", async (_label, make) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00.000Z"));
    for (let round = 0; round < 20; round += 1) {
      const store = make();
      await queueAll(store);
      expect((await store.list()).map((review) => review.artifactKind)).toEqual(KINDS);
    }
  });
});
