// A small delegation scores 1 on the default profile and yields a passed proof receipt; an empty
// session fails the message and topology checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateRuntimeSessionCommunication } from "@omega/core";
import { main } from "./smallest.ts";

test("score a session and keep its receipt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, receipt } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "passed: true, score 1",
    "  pass workflow.agent.messages",
    "  pass workflow.agent.communication_efficiency",
    "  pass workflow.agent.communication_topology",
    "  pass workflow.agent.no_circular_delegation",
    "  pass workflow.agent.max_interaction_latency_ms",
    "review: ready; receipt: passed, 5 checks"
  ]);
  assert.equal(result.passThreshold, 1, "the default threshold is a perfect score");
  assert.equal(result.profile.id, "billing-session-runtime-communication");
  assert.equal(receipt.protocol, "omega-evidence-proof/v0");
  assert.deepEqual(result.traceIds, ["billing-trace"]);
});

test("a session with no communication fails", () => {
  const empty = evaluateRuntimeSessionCommunication({ sessionId: "quiet", traceEvents: [] });
  assert.equal(empty.passed, false);
  assert.ok(empty.failedJudges.some((judge) => judge.kind === "workflow.agent.messages"));
});
