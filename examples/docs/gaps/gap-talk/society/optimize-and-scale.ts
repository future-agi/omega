// Orchestration "Society formation and evolution", optimizing and sizing a society: optimizeSociety
// proposes who should own each task type from measured fitness; planElasticScaling sizes an org to
// a backlog, adding a management layer when a manager would oversee too many teams.
import { layersNeeded, optimizeSociety, planElasticScaling, type OrgNode } from "@omega/core";

export async function main() {
  const proposal = optimizeSociety([ // (1)
    { agentId: "ana", taskType: "triage", successRate: 0.62, sampleSize: 20 },
    { agentId: "raj", taskType: "triage", successRate: 0.9, cost: 0.4, commQuality: 0.8,
      sampleSize: 12 },
    { agentId: "raj", taskType: "refunds", successRate: 0.15, sampleSize: 9 },
    { agentId: "lee", taskType: "refunds", successRate: 0.7, sampleSize: 2 } // (2)
  ], {
    assignments: [{ taskType: "triage", agentId: "ana" }, { taskType: "refunds", agentId: "raj" }]
  }, { minSampleSize: 3, minGain: 0.05 });
  for (const move of proposal.reassignments) {
    const { taskType, fromAgentId, toAgentId, fitnessGain } = move;
    console.log(`move ${taskType}: ${fromAgentId} -> ${toAgentId} (+${fitnessGain})`);
  }
  for (const weak of proposal.underperformers) {
    console.log(`underperformer ${weak.agentId} on ${weak.taskType}: ${weak.disposition}`);
  }
  console.log(`applied: ${proposal.applied}, rollback: ${proposal.rollbackRef.slice(0, 27)}...`);

  const backlog = Array.from({ length: 23 }, (_, i) => ({ id: `svc-${i + 1}`, goal: "migrate" }));
  const plan = planElasticScaling(backlog, { spanOfControl: 5, maxAgents: 30 }); // (3)
  const shape = (node: OrgNode | null): string =>
    node === null ? "" : node.kind === "team"
      ? `${node.id}(${node.items.length})`
      : `${node.id}[${node.children.map(shape).join(" ")}]`;
  console.log(`org: ${shape(plan.root)}`);
  console.log(`depth ${plan.depth}, ${plan.totalTeams} teams, ${plan.totalAgents} agents, ` +
    `${plan.deferred.length} deferred`);
  const layers = [4, 23, 140].map((n) => layersNeeded(n));
  console.log(`layers for 4, 23, 140 items: ${layers.join(", ")}`);
  return { proposal, plan };
}

if (process.argv[1] === import.meta.filename) await main();
