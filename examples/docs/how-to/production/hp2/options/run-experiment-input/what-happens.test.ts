// Tests what each RunExperimentInput option does, as the "What happens" block on "Run an experiment"
// prints it: the order of evaluation, the synthetic baseline, the strict margin, the tie-break, the
// metadata on the proposal, and the blocked outcome.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runExperiment } from "@omega/core";
import { main } from "./what-happens.ts";

test("what happens under each setting", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "baseline current (0.5)",
    "  evaluated: b, a, current",
    "  winner b (0.75), gain 0.25",
    "  proposal: rollbackRef current, metadata null",
    "no baseline",
    "  evaluated: a",
    "  winner a (0.25), gain 0.25",
    "  proposal: rollbackRef baseline_synthetic, metadata null",
    "baselineMargin: 0.25, gain 0.25",
    "  evaluated: b, current",
    "  winner b (0.75), gain 0.25",
    "  no proposal",
    "baselineMargin: 0.25, gain 0.5",
    "  evaluated: b, current",
    "  winner b (1), gain 0.5",
    "  proposal: rollbackRef current, metadata null",
    "winner below baseline",
    "  evaluated: b, current",
    "  winner b (0.25), gain -0.25",
    "  no proposal",
    "a tie",
    "  evaluated: b, a, current",
    "  winner a (0.75), gain 0.25",
    "  proposal: rollbackRef current, metadata null",
    "metadata",
    "  evaluated: b, current",
    "  winner b (0.75), gain 0.25",
    "  proposal: rollbackRef current, metadata {\"ticket\":\"SUP-12\"}",
    "no variants",
    "  blocked: No variants supplied — cannot run an experiment with an empty variant set."
  ]);
  assert.equal(log.mock.calls.length, lines.length);
});

test("goal: the evaluator receives it with every variant and the baseline, and the result keeps it", async () => {
  const goals: string[] = [];
  const outcome = await runExperiment({
    goal: "fewer escalations",
    variants: [{ id: "a", descriptor: {} }],
    baseline: { id: "current", descriptor: {} },
    evaluator: (variant, goal) => {
      goals.push(`${variant.id}: ${goal}`);
      return { variant, score: 1, passed: true };
    }
  });
  assert.deepEqual(goals, ["a: fewer escalations", "current: fewer escalations"]);
  assert.equal(outcome.goal, "fewer escalations");
  assert.equal(outcome.retainProposal, undefined, "the baseline scores 1 too: no gain, no proposal");
});

test("an evaluator that throws rejects the whole experiment", async () => {
  const scored: string[] = [];
  await assert.rejects(runExperiment({
    goal: "better answers",
    variants: [{ id: "a", descriptor: {} }, { id: "b", descriptor: {} }],
    baseline: { id: "current", descriptor: {} },
    evaluator: (variant) => {
      scored.push(variant.id);
      if (variant.id === "b") throw new Error("the suite for b did not load");
      return { variant, score: 1, passed: true };
    }
  }), /the suite for b did not load/);
  assert.deepEqual(scored, ["a", "b"], "the baseline is never scored");
});

test("ExperimentVariant: name and metadata stay on the variant the result carries", async () => {
  const outcome = await runExperiment({
    goal: "better answers",
    variants: [{ id: "a", name: "Photo rule", descriptor: { score: 1 }, metadata: { author: "support" } }],
    baseline: { id: "current", descriptor: { score: 0 } },
    evaluator: (variant) => ({ variant, score: Number(variant.descriptor.score), passed: true })
  });
  const [result] = outcome.variantResults ?? [];
  assert.equal(result?.variant.name, "Photo rule");
  assert.deepEqual(result?.variant.metadata, { author: "support" });
  assert.deepEqual(outcome.retainProposal?.winner.metadata, { author: "support" });
});
