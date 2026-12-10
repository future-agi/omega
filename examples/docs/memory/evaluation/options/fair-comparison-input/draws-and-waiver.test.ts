// Three draws against one is refused; a waiver with a blank `flatters` is refused; a complete waiver
// lets the comparison through and is carried into it, with the metric name, selection text and notes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFairComparison } from "@omega/memory/eval";
import { main } from "./draws-and-waiver.ts";

test("FairComparisonInput: budget, waiver, labels", async () => {
  assert.deepEqual(await main(), {
    refused: "Unequal configuration budget",
    incomplete: "A budget waiver is incomplete (flatters). A waiver that does not say who benefits from the unequal budget is not a disclosure.",
    metricName: "recall_all@5 @ contextK=5",
    draws: [3, 1],
    waiver: "store: an argmax over three draws against one",
    selectionRule: "leave-one-conversation-out, argmax on the other conversation",
    notes: ["Both sides read the same 4 questions."]
  });
});

test("a side must say where its pool came from", () => {
  const draws = [{ configurationId: "a", results: [{ questionId: "q", groupId: "g", score: 1 }] }];
  assert.throws(
    () => buildFairComparison({
      metricName: "m",
      ours: { side: "ours", pool: "", draws },
      theirs: { side: "theirs", pool: "x", draws }
    }),
    /does not say where its configuration pool came from/
  );
});
