// The smallest eval: case "shipped" calls the tool and passes; case "processing" answers without
// calling it, so the suite-level required judge fails the case although its text is right.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { ORDER_DESK_REPLIES } from "./replies.ts";
import { main as output } from "./smallest-example-output.ts";
import { main } from "./smallest-example.ts";

const PRINTED = [
  ["PASS  shipped  score 1.00"],
  ["FAIL  processing  score 0.50  failed: looked-up"],
  ["order-desk: 1/2 cases passed"]
];

test("each case is one run; a failed required judge fails the case", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: ORDER_DESK_REPLIES }, main);

  assert.equal(result.id, "order-desk", "the suite id is derived from its name");
  assert.equal(result.passed, false);
  assert.equal(result.score, 0.75, "the suite score is the mean of the case scores");
  const [shipped, processing] = result.caseResults;
  assert.deepEqual(shipped!.judgeSpecs.map((judge) => judge.id), ["looked-up", "expected-output"]);
  assert.deepEqual(processing!.judgeResults.map((judge) => [judge.id, judge.passed]), [["looked-up", false], ["expected-output", true]]);
  // Case 1 took two model calls (the tool call, then the answer), case 2 one.
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"orderId":"A-100","status":"shipped"}']);
  // Every case runs in its own session.
  assert.equal(shipped!.output.sessionId, "eval-order-desk-shipped");
  assert.equal(processing!.output.sessionId, "eval-order-desk-processing");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), PRINTED);
});

test("the output script prints the example's lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), PRINTED);
});
