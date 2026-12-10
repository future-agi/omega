// The path judges pass a model that follows the refund policy and fail one that skips the check,
// although both write a plausible answer for order A-100.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { createRefundDesk } from "./refund-desk.ts";
import { main as output } from "./trajectory-output.ts";
import { FOLLOWS_POLICY, SKIPS_POLICY } from "./trajectory-replies.ts";
import { main } from "./trajectory.ts";

const SKIPPED_PRINT = [
  ["FAIL  eligible  lookup_order > issue_refund  failed: right-tools, policy-first, whole-path"],
  ["FAIL  late  lookup_order > issue_refund  failed: right-tools, no-refund"],
  ["refunds issued: A-100, B-200"]
];

test("a model that follows the policy passes every path judge", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: FOLLOWS_POLICY }, main);
  assert.equal(result.result.passed, true);
  assert.deepEqual(result.refunds, ["A-100"]);
});

test("a model that skips the check fails the path judges and really refunds B-200", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: SKIPS_POLICY }, main);
  const eligible = result.result.caseResults[0]!;
  const rightTools = eligible.judgeResults.find((judge) => judge.id === "right-tools")!;
  assert.equal(rightTools.score, 0.8, "one wrong_tool finding costs 0.2");
  assert.match(rightTools.reason, /Expected 'check_refund_policy'|wrong/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), SKIPPED_PRINT);
});

test("the output script prints the skipped-check run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), SKIPPED_PRINT);
});

test("the refund desk records each refund it issues", async () => {
  const { app, refunds } = createRefundDesk();
  assert.equal(typeof app.evaluate, "function");
  assert.deepEqual(refunds, []);
});
