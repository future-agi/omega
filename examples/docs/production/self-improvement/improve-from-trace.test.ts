// The smallest self-improvement example: signals come from the trace of real runs, the proposal names
// one field, the gate decides, and rollback restores the prior spec. Also what does NOT happen: no
// change without criteria, and no change when the held-out results do not win.
import assert from "node:assert/strict";
import { test } from "node:test";
import { selfImproveAgentSpec, type AgentSpec } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./improve-from-trace-output.ts";
import { main } from "./improve-from-trace.ts";
import { kbReplies } from "./replies.ts";

const LINES = [
  'signals: {"toolFailures":{"search_kb":2},"toolCallsPerTurn":0.5}',
  "proposal: add_fallback_tool on tools",
  "decision: promote, tools search_kb + search_faq_cache",
  "improved: held-out pass rate 0.33 -> 1.00 (3 tasks; now passing: cancel, refund)",
  "gate: held-out promotion gate pass (regressions 0 <= maxRegressions 0, net +2 >= minNetImprovement 1)",
  "rollback: rollbackAgentSpecModification(outcome.applied) -> restores billing-bot spec fingerprint 9094d9c46ef4 (tools search_kb), prior to 90970ea09883"
];

test("two failed search_kb calls in the trace become a gated fallback-tool change", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [...kbReplies("refund"), ...kbReplies("cancel")] }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
  assert.equal(requests.length, 4);
  assert.deepEqual(result.outcome.applied?.gate.improved, ["cancel", "refund"]);
  assert.deepEqual(result.restored, result.outcome.applied?.rollback.priorSpec);
});

test("the output ends with what improved, the gate that passed, and the rollback call with the prior spec id", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: [...kbReplies("refund"), ...kbReplies("cancel")] }, main);
  const last3 = log.mock.calls.map((call) => String(call.arguments[0])).slice(-3);
  assert.deepEqual(last3, LINES.slice(-3));
  const applied = result.outcome.applied!;
  // The printed numbers and ids are the gate's and the rollback ref's own values.
  assert.equal(applied.gate.decision, "promote");
  assert.deepEqual([applied.gate.regressed.length, applied.gate.maxRegressions], [0, 0]);
  assert.deepEqual([applied.gate.netImprovement, applied.gate.minNetImprovement], [2, 1]);
  assert.ok(applied.rollback.priorSpecFingerprint.startsWith("9094d9c46ef4"));
  assert.ok(applied.rollback.resultSpecFingerprint.startsWith("90970ea09883"));
  assert.equal(result.restored.id, "billing-bot");
  process.stdout.write(`${last3.join("\n")}\n`);
});

test("empty criteria propose nothing and never consult the gate; a losing candidate changes nothing", () => {
  const spec: AgentSpec = { id: "b", name: "B", instructions: "x", model: "openai:gpt-4o-mini", tools: ["search_kb"] };
  const idle = selfImproveAgentSpec({
    spec,
    signals: { toolFailures: { search_kb: 9 } },
    criteria: {},
    gateInput: { baseline: {}, candidate: {} }
  });
  assert.equal(idle.proposal.changes.length, 0);
  assert.equal(idle.applied, undefined);
  assert.equal(idle.improvedSpec, undefined);

  const losing = selfImproveAgentSpec({
    spec,
    signals: { toolFailures: { search_kb: 2 } },
    criteria: { toolFailureThreshold: 2, fallbackTools: { search_kb: "search_faq_cache" } },
    gateInput: { baseline: { a: { passed: true } }, candidate: { a: { passed: false } } }
  });
  assert.equal(losing.applied?.decision, "reject");
  assert.equal(losing.improvedSpec, undefined);
});

test("the output script prints the example's lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
});
