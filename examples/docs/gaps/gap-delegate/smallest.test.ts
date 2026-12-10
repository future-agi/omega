// The smallest delegated-work example: the plan check blocks overlapping write scopes before any
// worker runs, and a clean plan becomes one mailbox delivery per lane that carries its scope.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest.ts";

export const EXPECTED = [
  "3 lanes: blocked",
  "  agent:coder-3 overlaps agent:coder-1: src/price.js <> src",
  "  agent:coder-3 overlaps agent:coder-2: src/format.js <> src",
  "2 lanes: passed",
  "  delegation to agent:coder-1, ack true",
  "  delegation to agent:coder-2, ack true"
];

test("overlapping scopes block the plan; a clean plan becomes deliveries", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { all, check, deliveries, plan } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.ok(all.conflicts.every((conflict) => conflict.severity === "blocking"), "block is the default");
  assert.equal(check.conflicts.length, 0);
  assert.equal(deliveries.length, plan.workItems.length);
  const scope = (deliveries[0]?.message.metadata as { worktreeScope?: unknown } | undefined)?.worktreeScope;
  assert.deepEqual(scope, { writeScope: ["src/price.js", "test/price.js"] }, "the worker receives its scope");
});

test("leases: the limits and rules the pages state", async () => {
  const { createOmegaWorktreeLease, evaluateOmegaWorktreeLeaseConflicts, evaluateOmegaWorktreeScopeHandoff,
    transitionOmegaWorktreeLease } = await import("@omega/core");
  const at = "2026-09-27T10:00:00.000Z";
  const lease = (id: string, paths: string[], extra = {}) =>
    createOmegaWorktreeLease({ leaseId: id, owner: { id: `agent:${id}`, kind: "agent" }, paths, createdAt: at, ...extra });

  // Only a trailing /* or /** is understood: a glob in the middle is compared as text.
  assert.equal(evaluateOmegaWorktreeLeaseConflicts([lease("a", ["src/*.js"]), lease("b", ["src/a.js"])]).status, "passed");
  assert.equal(evaluateOmegaWorktreeLeaseConflicts([lease("a", ["src/**"]), lease("b", ["src/a.js"])]).status, "blocked");
  // Two leases that both say warn give a warning, not a block.
  assert.equal(evaluateOmegaWorktreeLeaseConflicts([
    lease("a", ["src"], { conflictPolicy: "warn" }), lease("b", ["src/a.js"], { conflictPolicy: "warn" })
  ]).status, "warning");
  // An active lease past its expiresAt still conflicts; an expired one does not.
  const stale = lease("a", ["src"], { expiresAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(evaluateOmegaWorktreeLeaseConflicts([stale, lease("b", ["src/a.js"])]).status, "blocked");
  const expired = transitionOmegaWorktreeLease({ lease: stale, status: "expired", transitionedAt: at, reason: "timed out" });
  assert.equal(expired.leaseId, stale.leaseId);
  assert.notEqual(expired.fingerprint, stale.fingerprint);
  assert.deepEqual((expired.metadata?.transition as { previousStatus?: string }).previousStatus, "active");
  assert.equal(evaluateOmegaWorktreeLeaseConflicts([expired, lease("b", ["src/a.js"])]).status, "passed");
  // A lease needs paths.
  assert.throws(() => lease("c", []), /at least one path/);
  // A handoff with no write scope cannot pass.
  const handoff = evaluateOmegaWorktreeScopeHandoff({ changedFiles: ["src/a.js"] });
  assert.equal(handoff.status, "blocked");
  assert.equal(handoff.findings[0]?.kind, "missing_write_scope");
});

test("plans: an empty plan throws, and a JSON plan takes aliases and bare strings", async () => {
  const { createOmegaDelegatedWorkDispatchPlan, parseOmegaDelegatedWorkDispatchPlan } = await import("@omega/core");
  assert.throws(() => createOmegaDelegatedWorkDispatchPlan({ workItems: [] }), /at least one work item/);
  const plan = parseOmegaDelegatedWorkDispatchPlan(
    { id: "p1", goal: "Ship it", tasks: ["write the docs", { taskId: "t2", prompt: "fix the test", worker: "agent:qa" }] },
    { noAck: true }
  );
  assert.equal(plan.planId, "p1");
  assert.equal(plan.objective, "Ship it");
  assert.deepEqual(plan.workItems.map((item) => [item.workItemId, item.to.id, item.requiresAck]),
    [["work-1", "agent:worker", false], ["t2", "agent:qa", false]]);
  assert.equal(plan.from.id, "agent:main");
  assert.throws(() => parseOmegaDelegatedWorkDispatchPlan({ tasks: [{ id: "x" }] }), /requires content/);
});
