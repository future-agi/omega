// toolFailureThreshold + fallbackTools: a tool at or over the threshold gets its fallback appended to
// `tools`; a threshold alone, a fallback already in the spec, or no criterion proposes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fallback-tool.ts";
import { promoted } from "./promote.ts";
import { propose, SPEC } from "./propose.ts";

test("only search_kb crosses the threshold; each half alone proposes nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "threshold 2               add_fallback_tool on tools: add search_faq_cache (for search_kb)",
    "threshold 4               no change",
    "no fallbackTools          no change",
    "fallback already a tool   no change"
  ]);
});

test("the change targets `tools`, and the promoted spec lists the fallback after the others", () => {
  const signals = { toolFailures: { search_kb: 3 } };
  const { proposal } = propose("", signals, {
    toolFailureThreshold: 2,
    fallbackTools: { search_kb: "search_faq_cache" }
  });
  assert.equal(proposal.changes.length, 1);
  assert.equal(proposal.changes[0]?.kind, "add_fallback_tool");
  assert.equal(proposal.changes[0]?.field, "tools");
  assert.equal(proposal.changes[0]?.observed, 3);
  assert.equal(proposal.changes[0]?.threshold, 2);
  assert.deepEqual(promoted(SPEC, proposal).tools, ["search_kb", "lookup_order", "search_faq_cache"]);
  assert.equal(propose("", signals, {}).proposal.changes.length, 0, "no criteria, no change");
  assert.equal(
    propose("", signals, { fallbackTools: { search_kb: "search_faq_cache" } }).proposal.changes.length,
    0,
    "fallbackTools without toolFailureThreshold proposes nothing"
  );
});
