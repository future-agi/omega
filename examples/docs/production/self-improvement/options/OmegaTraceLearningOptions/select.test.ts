// traceId, traceIds, maxEvents, includePassedCases and maxCases: what each one reads or keeps, from
// the same three traced runs. Items learned from failures stay candidates whatever the mode.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { describeCapture } from "./describe.ts";
import { main } from "./select.ts";
import { supportApp } from "./support-app.ts";

const RUNS = ["1", "2", "3"].flatMap(twoToolReplies);

test("each option changes which events are read and which become items", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: RUNS }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "one trace           governance_review (candidate), tool_outcome search_kb (candidate)",
    "includePassedCases  governance_review (candidate), tool_outcome search_kb (candidate), tool_outcome lookup_order (candidate)",
    "maxCases: 1         governance_review (candidate)",
    "traceIds: [second]  governance_review (candidate), tool_outcome search_kb (candidate), governance_review (candidate), tool_outcome search_kb (candidate)",
    "maxEvents: 4        governance_review (candidate)"
  ]);
});

test("the captured failure is blocked from automatic promotion and quotes the traced error text", async () => {
  const { result } = await withReplay({ exchanges: RUNS }, supportApp);
  const capture = await result.app.learnFromTrace(result.traceIds[0]!);
  const failure = capture.items.find((item) => item.metadata?.toolName === "search_kb")!;
  assert.equal(failure.metadata?.reviewRequired, true);
  assert.equal(failure.metadata?.promotionAllowed, false);
  assert.match(failure.content, /^Fix or route around runtime tool search_kb after trace trace_[\w-]+ failed: knowledge base timed out$/);
  assert.equal(describeCapture({ ...capture, items: [] }), "no items");
  await assert.rejects(result.app.learnFromTrace([]), /at least one trace event/);
});
