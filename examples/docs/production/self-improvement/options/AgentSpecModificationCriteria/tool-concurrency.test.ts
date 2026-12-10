// toolConcurrencyThreshold + targetToolConcurrency: enough tool calls per turn raise
// `toolConcurrency` to the target (4 by default), and never lower it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tool-concurrency.ts";
import { promoted } from "./promote.ts";
import { propose, SPEC } from "./propose.ts";

test("the target defaults to 4 and never lowers a higher setting", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "threshold 2               adjust_tool_concurrency on toolConcurrency: unset -> 4",
    "threshold 2, target 6     adjust_tool_concurrency on toolConcurrency: unset -> 6",
    "threshold 4               no change",
    "spec already at 4         no change"
  ]);
});

test("the change targets `toolConcurrency`; a target alone proposes nothing", () => {
  const signals = { toolCallsPerTurn: 3 };
  const { proposal } = propose("", signals, { toolConcurrencyThreshold: 3 });
  assert.equal(proposal.changes[0]?.kind, "adjust_tool_concurrency");
  assert.equal(proposal.changes[0]?.field, "toolConcurrency");
  assert.equal(promoted(SPEC, proposal).toolConcurrency, 4);
  const atTwo = { ...SPEC, toolConcurrency: 2 };
  const raised = propose("", signals, { toolConcurrencyThreshold: 3 }, atTwo).proposal;
  assert.equal(promoted(atTwo, raised).toolConcurrency, 4);
  assert.equal(propose("", signals, { targetToolConcurrency: 8 }).proposal.changes.length, 0);
});
