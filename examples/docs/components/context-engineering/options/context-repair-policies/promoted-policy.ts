// The runtime option contextRepairPolicies: a promoted context repair policy shapes the next runs of
// its agent, in the org and for the user of the context it prefers (`capture` binds it). They recall the
// memory records of that context, and their context records cite the policy.
import {
  agent,
  applyContextVersionRepairPolicy,
  buildContextPack,
  compareContextVersionRepair,
  createContextVersionRepairOptimizationPlan,
  createOmega,
  createProviderFromModel,
  InMemoryContextRepairPolicyStore,
  InMemoryContextVersionRegistry,
  InMemoryMemoryStore,
  planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan
} from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const note = (content: string) => memory.put({ scope: "global", content, tags: [], importance: 0.5 });
  const free = await note("Seat 14A is free.");
  const aisle = await note("Ada prefers the aisle.");
  const contextVersions = new InMemoryContextVersionRegistry();
  const contextRepairPolicies = new InMemoryContextRepairPolicyStore(); // (1)
  const seats = agent({
    id: "seats",
    name: "Seats",
    instructions: "Pick a free seat.",
    model: "openai:gpt-4o-mini",
    memory: { enabled: true, scopes: ["global"], topK: 1 }
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory,
    contextVersions,
    contextRepairPolicies,
    agents: [seats]
  });

  const first = await app.run("Which seat is free?");
  const [baseline] = await contextVersions.list({ runId: first.id });
  const both = [{ record: free, score: 1 }, { record: aisle, score: 1 }];
  const reviewed = await contextVersions.capture({ // (2)
    agent: seats.spec,
    source: "manual",
    pack: buildContextPack(both, { query: "Which seat is free?" })
  });

  const comparison = compareContextVersionRepair(baseline!, reviewed, { minAddedRefs: 1 }); // (3)
  const plan = createContextVersionRepairOptimizationPlan(comparison, { minScoreToPromote: 0.5 });
  const ids = (status: string) => plan.actions.filter((a) => a.status === status).map((a) => a.id);
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    reviewedActionIds: ids("review_required"),
    completedActionIds: plan.actions.filter((a) => a.kind === "rehearse_repair").map((a) => a.id),
    rehearsalEvidenceRefs: ["rehearsal-1"]
  });
  const application = applyContextVersionRepairPolicy(rehearsal, {
    actorId: "ops",
    applicationEvidenceRefs: ["review-1"]
  });
  const promotion = planContextRepairPolicyPromotion({ application, capture: reviewed, status: "promoted", reviewerId: "ops" });
  const policy = await contextRepairPolicies.save(promotion.createInput!); // (4)

  const second = await app.run("Which seat is free?");
  const [shaped] = await contextVersions.list({ runId: second.id }); // (5)
  return { baseline: baseline!, reviewed, policy, shaped: shaped! };
}

if (process.argv[1] === import.meta.filename) await main();
