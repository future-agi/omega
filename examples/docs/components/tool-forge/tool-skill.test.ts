// RuntimeToolSkill: after a failed call and a later success it cautions with the learned fix; after a
// run of successes it says the tool is reliable; the summary counts successes and failures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolSkill } from "@omega/core";
import { main } from "./tool-skill.ts";

test("a caution with the learned fix, then a reliability note, then the summary", async (t) => {
  t.mock.method(console, "log", () => {});
  const [caution, reliable, summary] = await main();
  assert.match(caution!, /^after 2 calls: \[TOOL-SKILL\] "p95_latency" tends to FAIL on args `values` \(success ~50% over 2 calls\)/);
  assert.match(caution!, /Learned fix: PITFALL: .*\{"values":\[120,95\]\} FAILED \(reason: samples is required\)\. A later call with args \{"samples":\[120,95\]\} SUCCEEDED/);
  assert.equal(reliable, 'after 12 calls: [TOOL-SKILL] "p95_latency" is RELIABLE (success ~86% over 12 calls). Reuse the working pattern. Proven recipe: args `samples`.');
  assert.match(summary!, /^summary: p95_latency\s+mastery 0\.86 .*\(11✓\/1✗\)/);
});

test("below minObservationsForHint, or in the neutral band, recall says nothing", () => {
  const skill = new RuntimeToolSkill();
  skill.observeToolOutcome({ toolName: "t", ok: false, argsKey: "a", turn: 1 });
  skill.observeToolOutcome({ toolName: "t", ok: true, argsKey: "a", turn: 2 });
  assert.equal(skill.recall({ candidateTools: ["t"], turn: 3 }).hint, undefined, "2 of the default 3 observations");
  skill.observeToolOutcome({ toolName: "t", ok: true, argsKey: "a", turn: 3 });
  skill.observeToolOutcome({ toolName: "t", ok: true, argsKey: "a", turn: 4 });
  assert.equal(skill.recall({ candidateTools: ["t"], turn: 5 }).hint, undefined, "mean 4/6 sits between 0.5 and 0.85");
});
