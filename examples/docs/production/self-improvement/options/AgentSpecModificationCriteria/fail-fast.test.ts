// failFastThreshold: each tool at or over the threshold becomes fail_fast in `reliabilityPolicy`;
// the same failure counts can also propose a fallback tool, and the policy's default is kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fail-fast.ts";
import { promoted } from "./promote.ts";
import { propose, SPEC } from "./propose.ts";

test("one change per tool over the threshold, and a fallback as a second change", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "threshold 3               tighten_reliability on reliabilityPolicy: search_kb -> fail_fast",
    "threshold 1               tighten_reliability on reliabilityPolicy: lookup_order -> fail_fast",
    "                          tighten_reliability on reliabilityPolicy: search_kb -> fail_fast",
    "with a fallback too       tighten_reliability on reliabilityPolicy: search_kb -> fail_fast",
    "                          add_fallback_tool on tools: add search_faq_cache (for search_kb)",
    "already fail_fast         no change"
  ]);
});

test("the change targets `reliabilityPolicy` and keeps the policy's default", () => {
  const signals = { toolFailures: { search_kb: 3 } };
  const forgiving = { ...SPEC, reliabilityPolicy: { default: "forgiving" as const } };
  const { proposal } = propose("", signals, { failFastThreshold: 3 }, forgiving);
  assert.equal(proposal.changes[0]?.kind, "tighten_reliability");
  assert.equal(proposal.changes[0]?.field, "reliabilityPolicy");
  assert.deepEqual(promoted(forgiving, proposal).reliabilityPolicy, {
    default: "forgiving",
    perTool: { search_kb: "fail_fast" }
  });
  assert.equal(propose("", signals, {}).proposal.changes.length, 0);
});
