// Delegated work, main-worker negotiation: the lead offers a lane's terms, the worker counters to
// widen its write scope, and the settled terms become the lane's work order, its lease, its session
// and the scope its handoff is checked against. A counter carries only the terms in it, so the
// first agreement leaves the order incomplete and blocked; a full offer settles it.
import {
  createAgentNegotiationMove,
  createDelegatedWorkSession,
  createOmegaDelegatedWorkOrder,
  createOmegaMainWorkerNegotiation,
  createOmegaWorktreeLease,
  commitmentFromOmegaMainWorkerNegotiation,
  evaluateOmegaWorktreeScopeHandoff,
  type AgentNegotiationMove,
  type CreateOmegaDelegatedWorkOrderInput
} from "@omega/core";

const lead = { id: "agent:lead", kind: "agent" as const };
const coder = { id: "agent:coder-1", kind: "subagent" as const };
const at = (minute: number) => `2026-09-27T10:0${minute}:00.000Z`;
const offer = {
  lane: "discount",
  objective: "10% off orders of $100 or more",
  writeScope: ["src/price.js"],
  forbiddenScope: ["check.js", "test/receipt.js"],
  evidenceInputs: ["test/price.js"],
  verificationCommand: "node check.js",
  handoffFormat: "worker patch capture",
  mergeGate: "merge-back on a passing suite"
};

export async function main() {
  const moves: AgentNegotiationMove[] = [
    createAgentNegotiationMove({ from: lead, to: coder, kind: "offer", timestamp: at(0),
      terms: offer }),
    createAgentNegotiationMove({ from: coder, to: lead, kind: "counter", timestamp: at(1),
      terms: { writeScope: ["src/price.js", "test/price.js"] }, // (1)
      message: "I need to add a test for the discount." }),
    createAgentNegotiationMove({ from: lead, to: coder, kind: "accept", timestamp: at(2) })
  ];
  const settle = () =>
    createOmegaMainWorkerNegotiation({ main: lead, worker: coder, moves, taskId: "discount" });
  const orderOf = (terms = {}) =>
    createOmegaDelegatedWorkOrder(terms as CreateOmegaDelegatedWorkOrderInput);

  const first = settle();
  const incomplete = orderOf(first.agreedTerms); // (2)
  console.log(`round 1: ${first.status} after ${first.rounds} rounds; order ${incomplete.status}`);
  console.log(`  missing: ${incomplete.unknownFields.join(", ")}`);

  moves.push(
    createAgentNegotiationMove({ from: lead, to: coder, kind: "offer", timestamp: at(3),
      terms: { ...offer, writeScope: ["src/price.js", "test/price.js"] } }),
    createAgentNegotiationMove({ from: coder, to: lead, kind: "accept", timestamp: at(4) })
  );
  const settled = settle();
  const order = orderOf(settled.agreedTerms);
  const commitment = commitmentFromOmegaMainWorkerNegotiation(settled); // (3)
  console.log(`round 2: ${settled.status} after ${settled.rounds} rounds; order ${order.status}`);
  console.log(`commitment: ${commitment?.from.id} owes ${commitment?.to?.id}, ` +
    `${commitment?.status}`);

  const lease = createOmegaWorktreeLease({
    owner: coder,
    mergeOwner: lead,
    paths: order.writeScope
  });
  const session = createDelegatedWorkSession({
    sessionId: `lane-${order.lane}`,
    objective: order.objective,
    worker: coder,
    integrator: lead,
    worktreeLeases: [lease],
    successCriteria: [`${order.verificationCommand} exits 0`],
    expectedEvidence: [order.handoffFormat]
  });
  console.log(`session ${session.sessionId}: ${session.status}, lease ${lease.paths.join(", ")}`);

  const handoff = evaluateOmegaWorktreeScopeHandoff({ // (4)
    workOrder: order,
    changedFiles: ["src/price.js", "test/price.js", "test/receipt.js"]
  });
  console.log(`handoff check: ${handoff.status}`);
  for (const finding of handoff.findings) {
    console.log(`  ${finding.kind}: ${finding.paths.join(", ")}`);
  }
  return { first, incomplete, settled, order, commitment, lease, session, handoff };
}

if (process.argv[1] === import.meta.filename) await main();
