// With no policy, a command is allowed unless its risk is above "moderate". workerId, deliveryId,
// at and metadata are recorded; the id is derived from the content and not from `at`, unless you
// pass one; maxCommandBytes cuts only the stored copy, and the full command is what gets graded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaWorkerCommandApproval } from "@omega/core";
import { main } from "./record.ts";

test("the record carries the inputs, and the id is stable across re-grades", (t) => {
  t.mock.method(console, "log", () => {});
  const { graded, regraded, named, long, lines } = main();
  assert.equal(graded.decision, "requires_approval");
  assert.equal(graded.riskLevel, "critical");
  assert.deepEqual(graded.riskFactors, ["remote_pipe_to_shell", "network_fetch"]);
  assert.equal(graded.at, "2026-09-01T12:00:00.000Z");
  assert.deepEqual(graded.metadata, { ticket: "OPS-12" });
  assert.match(graded.approvalId, /^worker-command-approval-[0-9a-f]{16}$/);
  assert.equal(regraded.approvalId, graded.approvalId, "at is not part of the id");
  assert.notEqual(regraded.at, graded.at);
  assert.equal(named.approvalId, "approval-1");
  assert.equal(named.decision, "allowed", "no policy: a low-risk line is allowed");

  assert.equal(Buffer.byteLength(long.command), 32);
  assert.equal(long.commandTruncated, true);
  assert.equal(long.decision, "requires_approval", "graded on the full line, whose sudo was cut from the stored copy");
  assert.ok(long.riskFactors.includes("privilege_escalation"));
  assert.equal(lines.length, 5);
});

test("a different worker or metadata gives a different id", () => {
  const base = { command: "npm test", workerId: "worker-7" };
  const a = createOmegaWorkerCommandApproval(base);
  const b = createOmegaWorkerCommandApproval({ ...base, workerId: "worker-8" });
  const c = createOmegaWorkerCommandApproval({ ...base, metadata: { ticket: "OPS-13" } });
  assert.notEqual(a.approvalId, b.approvalId);
  assert.notEqual(a.approvalId, c.approvalId);
  assert.equal(a.workerId, "worker-7");
  assert.equal(a.deliveryId, undefined, "an input left out is left off the record");
});
