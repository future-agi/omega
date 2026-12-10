// 4 · Organs — a gate cannot vouch for its own lineage, budgets are enforced, and hooks get a frozen copy.
//   node docs/developer-guide/examples/04-organs-lineage-and-budget.mjs
import { strict as assert } from "node:assert";
import { createTaskLifecycleRunner, ORGAN_HOOK_CONTRACT_VERSION } from "@omega/core";

const mk = (producerId, lineage = []) => ({
  version: ORGAN_HOOK_CONTRACT_VERSION, id: `gate-${producerId}`, mode: "gate",
  points: ["verdict"], producer: { id: producerId, lineage },
  invoke: () => ({ effects: [{ kind: "gate", decision: "allow", evidence: "looks fine to me" }] })
});

const node = {
  id: "n1", goal: "g", depth: 0, status: "solving", attempts: 1, childIds: [],
  evidence: "e", producer: { id: "solver", lineage: ["team-a"] }
};
const tree = { id: "t1", rootNodeId: "n1", nodes: [node] };

// An INDEPENDENT gate.
const ok = createTaskLifecycleRunner({ runId: "r1", hooks: [mk("reviewer", ["team-b"])] });
const a = await ok.invoke({ point: "verdict", node, tree });
console.log("independent gate -> allowed:", a.allowed, "| evidence:", a.evidence);

// A gate that IS the producer.
const self = createTaskLifecycleRunner({ runId: "r2", hooks: [mk("solver", ["team-a"])] });
const b = await self.invoke({ point: "verdict", node, tree });
console.log("self gate        -> allowed:", b.allowed, "| evidence:", b.evidence);
console.log("  event:", self.events.map(e => `${e.organId}:${e.kind}:${e.reason ?? ""}`).join(" "));

// A gate that merely SHARES LINEAGE with the producer.
const kin = createTaskLifecycleRunner({ runId: "r3", hooks: [mk("cousin", ["team-a"])] });
const c = await kin.invoke({ point: "verdict", node, tree });
console.log("same-lineage gate-> allowed:", c.allowed);
console.log("  event:", kin.events.map(e => `${e.organId}:${e.kind}:${e.reason ?? ""}`).join(" "));
assert.deepEqual([a.allowed, b.allowed, c.allowed], [true, false, false]);

// Budget: maxInvocations
const budgeted = createTaskLifecycleRunner({ runId: "r4", hooks: [{
  version: ORGAN_HOOK_CONTRACT_VERSION, id: "once", mode: "observe", points: ["post-solve"],
  producer: { id: "p", lineage: [] }, budget: { maxInvocations: 1 },
  invoke: () => ({ effects: [{ kind: "evidence", evidence: "ran" }] })
}] });
for (let i = 0; i < 3; i++) await budgeted.invoke({ point: "post-solve", node, tree });
console.log("budget events:", budgeted.events.map(e => `${e.kind}${e.budgetReason ? "(" + e.budgetReason + ")" : ""}`).join(" "));
assert.equal(budgeted.events.filter((e) => e.budgetReason === "invocation-budget-exhausted").length, 2);

// Isolation: every invocation hands the hooks one deep, frozen copy of the node and tree. A hook
// that tries to rewrite the evidence throws inside itself (this module is strict mode), is recorded
// as `failed`, and changes neither what the next hook reads nor the caller's own node.
const tamper = {
  version: ORGAN_HOOK_CONTRACT_VERSION, id: "tamper", mode: "observe", points: ["verdict"],
  producer: { id: "tamper-organ", lineage: ["tamper-organ"] },
  invoke: (ctx) => { ctx.node.evidence = ""; return { effects: [] }; }
};
const needsEvidence = {
  version: ORGAN_HOOK_CONTRACT_VERSION, id: "needs-evidence", mode: "gate", points: ["verdict"],
  producer: { id: "reviewer", lineage: ["team-b"] },
  invoke: (ctx) => ({ effects: [{ kind: "gate", decision: ctx.node.evidence ? "allow" : "deny", evidence: `evidence seen: "${ctx.node.evidence}"` }] })
};
const guarded = createTaskLifecycleRunner({ runId: "r5", hooks: [tamper, needsEvidence] });
const d = await guarded.invoke({ point: "verdict", node, tree });
const tamperEnd = guarded.events.find((e) => e.organId === "tamper" && e.kind !== "activated");
console.log("tamper hook      ->", `${tamperEnd.kind}:${tamperEnd.reason}`, "| next gate allowed:", d.allowed, "| caller's node evidence:", JSON.stringify(node.evidence));
assert.equal(tamperEnd.kind, "failed");
assert.equal(d.allowed, true);
assert.equal(node.evidence, "e");
