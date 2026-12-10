import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryConsolidationPlanFromBundle } from "@omega/memory";
import { main } from "./plan.ts";
import { duplicateStore } from "../../store-fixture.ts";

test("each threshold moves which records get an action", async () => {
  assert.deepEqual(await main(), {
    defaults: ["archive_working_memory", "prune_memory", "refresh_retrieval_index", "replay_episode"],
    youngWorking: ["prune_memory", "refresh_retrieval_index", "replay_episode"],
    strictReplay: ["archive_working_memory", "prune_memory", "refresh_retrieval_index"],
    keepDuplicates: ["archive_working_memory", "refresh_retrieval_index", "replay_episode"],
    recorded: { reviewerId: "ops-lead", reason: "monthly rest cycle" }
  });
});

test("invalid plan options throw RangeError", async () => {
  const { bundle } = await duplicateStore();
  assert.throws(() => createMemoryConsolidationPlanFromBundle(bundle, { now: "yesterday" }), RangeError);
  assert.throws(() => createMemoryConsolidationPlanFromBundle(bundle, { lowImportanceThreshold: 2 }), RangeError);
  assert.throws(() => createMemoryConsolidationPlanFromBundle(bundle, { maxEpisodicAgeMs: -1 }), RangeError);
});
