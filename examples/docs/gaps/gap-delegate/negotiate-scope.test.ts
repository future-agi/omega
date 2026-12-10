// Main-worker negotiation, keyless: the moves are data, so the settlement is deterministic. A
// counter's terms replace the offer's, the settled terms drive the work order, and only an agreed
// negotiation yields a commitment.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commitmentFromOmegaMainWorkerNegotiation,
  createAgentNegotiationMove,
  createOmegaMainWorkerNegotiation
} from "@omega/core";
import { main } from "./negotiate-scope.ts";

export const EXPECTED = [
  "round 1: agreed after 2 rounds; order blocked",
  "  missing: lane, objective, forbiddenScope, evidenceInputs, verificationCommand, handoffFormat, mergeGate",
  "round 2: agreed after 3 rounds; order ready",
  "commitment: agent:coder-1 owes agent:lead, active",
  "session lane-discount: planned, lease src/price.js, test/price.js",
  "handoff check: blocked",
  "  outside_write_scope: test/receipt.js",
  "  forbidden_scope: test/receipt.js"
];

test("the worker's counter widens the scope and the settled terms become the lane's order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result.first.agreedTerms, { writeScope: ["src/price.js", "test/price.js"] });
  assert.equal(result.incomplete.mergeBlocked, true);
  assert.equal(result.order.mergeBlocked, false);
  assert.deepEqual(result.order.writeScope, ["src/price.js", "test/price.js"]);
  assert.match(result.commitment?.statement ?? "", /^Deliver agreed terms: \{.*"writeScope":\["src\/price.js","test\/price.js"\]/);
  assert.deepEqual(result.session.worktreeLeaseIds, [result.lease.leaseId]);
  assert.deepEqual(result.session.successCriteria, ["node check.js exits 0"]);
  assert.equal(result.session.handoffMessage.intent, "delegation");
});

test("no agreement, no commitment; a trailing question stays open", () => {
  const lead = { id: "agent:lead", kind: "agent" as const };
  const coder = { id: "agent:coder-1", kind: "subagent" as const };
  const offer = createAgentNegotiationMove({ from: lead, to: coder, kind: "offer", terms: { lane: "x" }, timestamp: "2026-09-27T10:00:00.000Z" });
  const ask = createAgentNegotiationMove({ from: coder, to: lead, kind: "ask", message: "Which branch?", timestamp: "2026-09-27T10:01:00.000Z" });
  const open = createOmegaMainWorkerNegotiation({ main: lead, worker: coder, moves: [offer, ask] });
  assert.equal(open.status, "open");
  assert.deepEqual(open.openQuestions, ["Which branch?"]);
  assert.equal(commitmentFromOmegaMainWorkerNegotiation(open), undefined);
  const reject = createAgentNegotiationMove({ from: coder, to: lead, kind: "reject", timestamp: "2026-09-27T10:02:00.000Z" });
  const rejected = createOmegaMainWorkerNegotiation({ main: lead, worker: coder, moves: [offer, reject] });
  assert.equal(rejected.status, "rejected");
  assert.equal(commitmentFromOmegaMainWorkerNegotiation(rejected), undefined);
});
