// Options example: TaskLifecycleRunnerOptions.hooks, a hook's budget and producer. A hook past its
// maxInvocations is skipped, and so is a gate whose producer shares lineage with the node's.
import {
  ORGAN_HOOK_CONTRACT_VERSION,
  createTaskLifecycleRunner,
  type OrganHook,
  type ProducerIdentity,
  type TaskLifecycleInvocation
} from "@omega/core";

function verdictOn(producer?: ProducerIdentity): TaskLifecycleInvocation {
  const node = {
    id: "n1", goal: "2+3", depth: 0, status: "solving", attempts: 1, childIds: [],
    ...(producer ? { producer } : {})
  } as const;
  return {
    point: "verdict",
    node,
    tree: { id: "sum-tree", rootNodeId: "n1", nodes: [node] },
    certificate: { verdict: "pass", evidence: "2+3=5", certificateKind: "execute" }
  };
}

export async function main() {
  const reviewer: OrganHook = {
    version: ORGAN_HOOK_CONTRACT_VERSION, id: "reviewer", mode: "gate", points: ["verdict"],
    producer: { id: "reviewer", lineage: ["review-team"] },
    budget: { maxInvocations: 1 }, // (1)
    invoke: () => ({ effects: [{ kind: "gate", decision: "allow", evidence: "sum checked" }] })
  };
  const runner = createTaskLifecycleRunner({ runId: "sum-run-1", hooks: [reviewer] });
  const first = await runner.invoke(verdictOn());
  const second = await runner.invoke(verdictOn()); // (2)

  const next = createTaskLifecycleRunner({ runId: "sum-run-2", hooks: [reviewer] });
  const ownTeam = await next.invoke(verdictOn({ id: "solver-7", lineage: ["review-team"] })); // (3)
  const otherTeam = await next.invoke(verdictOn({ id: "solver-8", lineage: ["math-team"] }));
  return {
    first: first.allowed,
    second: { allowed: second.allowed, evidence: second.evidence },
    ownTeam: { allowed: ownTeam.allowed, evidence: ownTeam.evidence },
    otherTeam: otherTeam.allowed, // (4)
    skipped: [...runner.events, ...next.events]
      .filter((event) => event.kind === "skipped")
      .map((event) => `${event.runId}: ${event.reason}`)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
