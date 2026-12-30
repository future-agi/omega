// Result memory still checks the tutorial's release notes. A goal key can match while the release
// changes: accepting an old certificate would silently omit a newly requested change.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  InMemoryVerifiedTreeMemory,
  goalKeyOf,
  inputHashOf,
  runVerifiedTaskTree,
  type NodeCertifier,
  type TreeEvent
} from "@future-agi/omega-core";
import { functionModel, scriptedModel } from "@future-agi/omega-core/testing";
import { GOAL } from "./01-fixed-plan.ts";
import { certify } from "./02-check-each-answer.ts";
import { solveWithFeedback } from "./03-reflect.ts";
import { ALL_FIVE, MISSING_412 } from "./replies.ts";

for (const verdict of ["fail", "insufficient"] as const) {
  test(`a ${verdict} on cached release notes discards the recall and solves afresh`, async () => {
    const memory = new InMemoryVerifiedTreeMemory();
    memory.saveVerified({
      goalKey: goalKeyOf(GOAL), inputHash: inputHashOf(undefined), output: MISSING_412,
      evidence: "previous release accepted", certificateKind: "execute"
    });
    const checks: { output: unknown; recalled: boolean }[] = [];
    const events: TreeEvent[] = [];
    const provider = scriptedModel({ id: "release-memory", turns: [ALL_FIVE] });
    const check: NodeCertifier = async (node) => {
      checks.push({ output: node.output, recalled: node.recalled === true });
      const certificate = await certify(node);
      return node.recalled ? { ...certificate, verdict } : certificate;
    };
    const tree = await runVerifiedTaskTree(GOAL, {
      memory,
      solve: solveWithFeedback(provider),
      certify: check,
      decompose: async () => ({ subgoals: [] }),
      maxAttemptsPerNode: 1, maxDepth: 0,
      onEvent: (event) => { events.push(event); }
    });
    assert.deepEqual(checks, [
      { output: MISSING_412, recalled: true }, { output: ALL_FIVE, recalled: false }
    ]);
    assert.deepEqual([tree.verified, tree.root.output, tree.root.attempts, tree.root.recalled],
      [true, ALL_FIVE, 1, undefined]);
    assert.ok(events.some((event) => event.kind === "recall_rejected"));
    assert.equal(provider.requests.length, 1);
    assert.equal(provider.requests[0]!.messages.at(-1)!.content, GOAL,
      "a rejected recall is cleared before solving; it does not become retry feedback");
    assert.equal(memory.snapshot().verified[0]!.output, ALL_FIVE,
      "only the freshly certified notes replace the cached result");
  });
}

test("a passing recall runs certify again and saves the model call", async () => {
  const memory = new InMemoryVerifiedTreeMemory();
  memory.saveVerified({
    goalKey: goalKeyOf(GOAL), inputHash: inputHashOf(undefined), output: ALL_FIVE,
    evidence: "previous release accepted", certificateKind: "execute"
  });
  let checks = 0;
  const provider = functionModel({ id: "unused-writer", respond: () => { throw new Error("unused-writer: not called"); } });
  const tree = await runVerifiedTaskTree(GOAL, {
    memory,
    solve: solveWithFeedback(provider),
    certify: async (node) => { checks += 1; return certify(node); },
    decompose: async () => ({ subgoals: [] })
  });
  assert.deepEqual([checks, provider.requests.length, tree.verified, tree.root.recalled],
    [1, 0, true, true]);
  assert.equal(tree.root.evidence, "[recalled] all 5 changes, no others");
});
