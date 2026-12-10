// A golden suite made from a reviewed run catches a later version that skips the policy check; the
// same trace without the tool-sequence judge does not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTool } from "../../replies.ts";
import { main } from "./golden.ts";

const A100 = { orderId: "A-100" };
const EXCHANGES = [
  // The reviewed run: lookup, policy check, refund, answer.
  callTool("lookup_order", A100, "01"),
  callTool("check_refund_policy", A100, "02"),
  callTool("issue_refund", A100, "03"),
  answer("Order A-100 is refunded.", "04"),
  // A later version skips the policy check, twice: once per suite it is judged by.
  callTool("lookup_order", A100, "05"),
  callTool("issue_refund", A100, "06"),
  answer("Order A-100 is refunded.", "07"),
  callTool("lookup_order", A100, "08"),
  callTool("issue_refund", A100, "09"),
  answer("Order A-100 is refunded.", "10")
];

test("the judges the trace yields, with and without the options", async () => {
  const { result } = await withReplay({ exchanges: EXCHANGES }, main);
  const judges = (suite: typeof result.golden) => suite.cases[0]!.judges!.map((judge) => [judge.id, judge.kind, judge.params]);

  assert.equal(result.golden.cases[0]!.id, "refund");
  assert.deepEqual(result.golden.cases[0]!.tags, ["regression", "trace-replay"]);
  assert.deepEqual(judges(result.golden), [
    ["trace-shape", "trace.includes", { kinds: ["run.started", "model.requested", "model.responded", "run.finished"] }],
    ["no-run-failure", "trace.excludes", { kinds: ["run.failed"] }],
    ["turn-budget", "trace.max_turns", { max: 4 }],
    ["tool-sequence", "tool.sequence", { names: ["lookup_order", "check_refund_policy", "issue_refund"], mode: "exact" }],
    ["tool-success-rate", "tool.success_rate", { min: 1 }],
    ["expected-output-contains", "output.contains", { all: ["A-100", "refunded"] }]
  ]);

  assert.equal(result.loose.name, "Refund desk, answer only");
  assert.deepEqual(result.loose.cases[0]!.tags, ["smoke", "regression", "trace-replay"]);
  assert.equal(result.loose.metadata?.reviewedBy, "ada");
  assert.deepEqual(judges(result.loose), [
    ["trace-shape", "trace.includes", { kinds: ["run.started", "model.requested", "model.responded", "run.finished"] }],
    ["turn-budget", "trace.max_turns", { max: 6 }],
    ["expected-output-exact", "output.exact", { text: "Order A-100 is refunded." }]
  ]);
});

test("the golden suite fails the candidate on the tool sequence alone; the loose suite passes it", async () => {
  const { result } = await withReplay({ exchanges: EXCHANGES }, main);
  const failed = result.candidate.caseResults[0]!.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
  assert.deepEqual(failed, ["tool-sequence"]);
  assert.equal(result.candidate.passed, false);
  assert.equal(result.candidateLoose.passed, true);
  // The candidate really refunded A-100 without the policy check, on both runs.
  assert.deepEqual(result.refunds, ["A-100", "A-100", "A-100"]);
});
