// The workflow optimizer with a communication profile: the profile's checks join the eval suite, the
// candidate that passes them is selected, and the promotion plan becomes a promoted, release-bound
// policy record; a second save of the policy id is version 2, and retiring v1 leaves nothing live.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./optimizer-output.ts";
import { MODEL, responder } from "./optimizer-replies.ts";
import { main } from "./optimizer.ts";

export const EXPECTED_PREFIX = [
  "direct: score 0.67, passed false",
  "reviewed: score 1.00, passed true",
  "selected: reviewed (accepted true)",
  "policy v1: promoted, release support-2.4"
];

test("the profile selects the reviewed workflow and becomes a policy", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines.slice(0, 4), EXPECTED_PREFIX);
  assert.match(lines[4]!, /^policy v2: candidate, previous wcomm_policy_[0-9a-f]{16}$/);
  assert.equal(lines[5], "live policy: none; v1 is now retired");
  assert.equal(requests.length, 3, "one drafter turn for direct, a drafter and a reviewer for reviewed");
  const judges = result.optimized.candidates[0]!.evalResults[0]!.caseResults[0]!.judgeResults;
  assert.equal(judges[0]?.reason, "Agent communication trace had 2 message(s).");
  assert.deepEqual(result.first.tags, ["workflow-optimization", "release-bound", "workflow-communication-policy"]);
  assert.equal(result.stricter.previousVersionId, result.first.id);
});

test("the output script runs the same example", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.slice(0, 4).map((call) => call.arguments[0]), EXPECTED_PREFIX);
});
