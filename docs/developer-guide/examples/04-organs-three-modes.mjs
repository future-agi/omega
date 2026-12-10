// 4 · Organs — three modes on one lifecycle runner, and what the runner refuses when it is built.
//   node docs/developer-guide/examples/04-organs-three-modes.mjs
import { strict as assert } from "node:assert";
import { createTaskLifecycleRunner, ORGAN_HOOK_CONTRACT_VERSION } from "@omega/core";

const node = {
  id: "n1", goal: "ship the thing", depth: 0, status: "solving", attempts: 1,
  childIds: [], output: "done", evidence: "ran the tests",
  producer: { id: "solver", lineage: ["solver"] }
};
const tree = { id: "t1", rootNodeId: "n1", nodes: [node] };

const audit = {
  version: ORGAN_HOOK_CONTRACT_VERSION, id: "audit", mode: "observe",
  points: ["post-solve", "verdict"],
  producer: { id: "audit-organ", lineage: ["audit-organ"] },
  invoke: (ctx) => ({ effects: [{ kind: "evidence", evidence: `saw ${ctx.node.id} at ${ctx.point}` }] })
};

const coach = {
  version: ORGAN_HOOK_CONTRACT_VERSION, id: "coach", mode: "advise",
  points: ["post-solve"],
  producer: { id: "coach-organ", lineage: ["coach-organ"] },
  invoke: () => ({ effects: [{ kind: "advice", message: "add a regression test" }] })
};

const gate = {
  version: ORGAN_HOOK_CONTRACT_VERSION, id: "needs-evidence", mode: "gate",
  points: ["verdict"],
  producer: { id: "gate-organ", lineage: ["gate-organ"] },
  invoke: (ctx) => ({
    effects: [{
      kind: "gate",
      decision: (ctx.node.evidence ?? "").length > 0 ? "allow" : "deny",
      evidence: "verdict requires non-empty evidence"
    }]
  })
};

const runner = createTaskLifecycleRunner({ runId: "r1", hooks: [audit, coach, gate] });

const post = await runner.invoke({ point: "post-solve", node, tree });
console.log("post-solve  allowed:", post.allowed, "| advice:", post.advice, "| evidence:", post.evidence);

const verdict = await runner.invoke({ point: "verdict", node, tree });
console.log("verdict     allowed:", verdict.allowed, "| evidence:", verdict.evidence);

const bare = { ...node, evidence: "" };
const denied = await runner.invoke({ point: "verdict", node: bare, tree: { ...tree, nodes: [bare] } });
console.log("no-evidence allowed:", denied.allowed);
// Every event names its organ in `organId`.
console.log("events:", runner.events.map((e) => `${e.organId}:${e.kind}`).join(" "));
assert.deepEqual([post.allowed, verdict.allowed, denied.allowed], [true, true, false]);
assert.ok(runner.events.every((e) => typeof e.organId === "string" && e.organId.length > 0));

// The runner checks every hook when it is built, so a bad organ never reaches a task.
const refusal = (hooks) => {
  try {
    createTaskLifecycleRunner({ runId: "r2", hooks });
  } catch (error) {
    assert.ok(error instanceof TypeError);
    return error.message;
  }
  throw new Error("expected createTaskLifecycleRunner to refuse these hooks");
};
// A hand-written hook with `points` as a string and no producer or invoke:
console.log("malformed hook   ->", refusal([{ version: ORGAN_HOOK_CONTRACT_VERSION, id: "x", mode: "gate", points: "verdict" }]));
console.log("gate at pre-solve->", refusal([{ ...gate, id: "early-gate", points: ["pre-solve"] }]));
console.log("duplicate id     ->", refusal([audit, audit]));
