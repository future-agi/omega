// Propose a change: one learning cycle reads the tenant's graded runs, adds up the weakness they
// record, and proposes the guard sentence the criteria name. It changes nothing itself.
import {
  AgentExperienceStore,
  deployAgent,
  runImprovementCycle,
  type ImprovementCycleDeps
} from "@omega/core";
import { FIRST_SPEC, LOOK_IT_UP } from "./desk.ts";

const AT = "2026-09-27T09:00:00.000Z";

export async function main() {
  const agent = deployAgent({
    agentId: "order-desk", tenantScope: "acme", spec: FIRST_SPEC, tools: ["lookup_order"],
    successSignal: { kind: "explicit-reward" }, createdAt: AT
  });
  const store = new AgentExperienceStore();
  const failed: [string, string][] = [["A-2", "trace-0192"], ["A-3", "trace-0193"]];
  for (const [order, trace] of failed) {
    store.append({
      agentId: "order-desk", tenantScope: "acme", version: "v0", at: AT,
      input: `Where is ${order}?`, traceRef: trace, outcome: "failure", executedScore: 0,
      metadata: { weakness: { errorClasses: { unverified_status: 1 } } }
    });
  }
  const deps: ImprovementCycleDeps = {
    dueDecider: () => ({ due: true }), // (1)
    criteria: { // (2)
      errorClassThreshold: 2,
      instructionGuards: { unverified_status: LOOK_IT_UP }
    },
    proposedAt: AT,
    consolidateOptions: { now: AT, idFactory: (prefix, i) => `${prefix}_${i}` }
  };

  const candidate = runImprovementCycle({ agent, store, deps }); // (3)
  for (const change of candidate?.spec.changes ?? []) {
    console.log(`${change.kind}: ${change.reason}`);
  }
  console.log(`from runs: ${candidate?.derivedFromExperienceIds.join(", ")}`);
  console.log(`memory proposals: ${candidate?.memoryDelta.summary.totalProposals}`);
  console.log(`agent still serves ${agent.activeVersion}`);
  const later = { ...deps, dueDecider: () => ({ due: false }) }; // (4)
  const notDue = runImprovementCycle({ agent, store, deps: later });
  console.log(`not due: ${notDue}`);
  return { candidate, notDue };
}

if (process.argv[1] === import.meta.filename) await main();
