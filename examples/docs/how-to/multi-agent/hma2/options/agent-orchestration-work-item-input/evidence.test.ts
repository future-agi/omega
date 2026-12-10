// expectedEvidence blocks until a recorded event carries the ref; context, memory and artifact refs
// become a context lease the plan issues itself; a ref the plan already carries satisfies itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./evidence.ts";

test("expectedEvidence blocks until progress records the same ref", async () => {
  const { notYet, produced } = await main();
  assert.deepEqual(notYet.missing, ["notes/2.4.0.md"]);
  assert.deepEqual(produced.missing, []);
  assert.ok(produced.receipt.evidenceRefs.includes("notes/2.4.0.md"));
});

test("context, memory and artifact refs become one lease held by the owner", async () => {
  const { withContext } = await main();
  const [lease] = withContext.plan.contextLeases;
  assert.equal(lease!.holder.id, "agent:writer");
  assert.deepEqual(lease!.permissions, ["read", "cite", "write_back"]);
  assert.deepEqual(lease!.refs.map((ref) => `${ref.kind}:${ref.id}`), [
    "context:CHANGELOG.md", "memory:memory:style-guide", "artifact:notes/2.3.0.md"
  ]);
  assert.deepEqual(withContext.plan.tasks[0]!.contextLeaseIds, [lease!.id]);
  // The plan issued the lease, so the lease gate passes before any work is recorded.
  assert.equal(withContext.receipt.gates.find((gate) => gate.phase === "lease")?.status, "passed");
  // The refs travel on the delegation message.
  assert.deepEqual(withContext.plan.delegationMessages[0]!.contextRefs, ["CHANGELOG.md"]);
});

test("a ref listed in both artifactRefs and expectedEvidence counts as produced before any work", async () => {
  const { selfSatisfied } = await main();
  assert.deepEqual(selfSatisfied.missing, []);
  const synchronize = selfSatisfied.receipt.issues.map((issue) => issue.code);
  assert.ok(synchronize.includes("work_unfinished"), "the item itself is still not done");
});
