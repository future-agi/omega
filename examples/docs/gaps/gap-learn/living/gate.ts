// Gate it on held-out replay: the same candidate judged on four held-out questions and on twelve.
// A clean win on four is not enough evidence for the robust check; on twelve it promotes and a
// version is written.
import {
  AgentExperienceStore,
  createLineageDag,
  deployAgent,
  deployedAgentToSpec,
  evaluatePromotion,
  makeHeldOutReplayer,
  runImprovementCycle,
  type HeldOutSlice
} from "@omega/core";
import { FIRST_SPEC, HELD_OUT, LOOK_IT_UP, seededSampler, solverFor } from "./desk.ts";

const AT = "2026-09-27T09:00:00.000Z";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const agent = deployAgent({
    agentId: "order-desk", tenantScope: "acme", spec: FIRST_SPEC, tools: ["lookup_order"],
    successSignal: { kind: "explicit-reward" }, createdAt: AT
  });
  const lineage = createLineageDag();
  const genesis = JSON.parse(JSON.stringify(deployedAgentToSpec(agent)));
  lineage.add({ id: "v0", parents: [], fitness: 0, meta: { spec: genesis } });
  const store = new AgentExperienceStore();
  store.append({
    agentId: "order-desk", tenantScope: "acme", version: "v0", at: AT, input: "Where is A-2?",
    outcome: "failure", executedScore: 0,
    metadata: { weakness: { errorClasses: { unverified_status: 2 } } }
  });
  const candidate = runImprovementCycle({
    agent, store,
    deps: {
      dueDecider: () => ({ due: true }), proposedAt: AT,
      criteria: { errorClassThreshold: 2, instructionGuards: { unverified_status: LOOK_IT_UP } }
    }
  })!;

  const replay = makeHeldOutReplayer(solverFor(model));
  const deps = { replay, sampler: seededSampler(42), lineage };
  const four: HeldOutSlice = { // (1)
    tasks: HELD_OUT.tasks.filter((t) => ["A-1", "A-2", "A-3", "A-5"].includes(t.id.slice(7)))
  };
  for (const heldOut of [four, HELD_OUT]) {
    const result = await evaluatePromotion({ agent, candidate, heldOut, deps }); // (2)
    const { heldOut: counts, robust, stage } = result.evidence;
    console.log(`${heldOut.tasks.length} tasks: candidate ${counts.candidate.passed}, ` +
      `active ${counts.active.passed}, P(better) ${robust.probCandidateBetter.toFixed(2)}: ` +
      `${result.decision}${result.decision === "reject" ? ` at ${stage}` : ""}` +
      `${result.lineageNode !== undefined ? `, wrote ${result.lineageNode.id}` : ""}`); // (3)
  }
  return { lineage };
}

if (process.argv[1] === import.meta.filename) await main();
