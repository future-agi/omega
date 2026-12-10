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
  InMemoryTraceSink,
  planContextRepairPolicyPromotion,
  rehearseContextVersionRepairOptimizationPlan
} from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const note = (content: string) => memory.put({ scope: "global", content, tags: [], importance: 0.5 });
  const both = [{ record: await note("Seat 14A is free."), score: 1 }, { record: await note("Ada prefers the aisle."), score: 1 }];
  const contextVersions = new InMemoryContextVersionRegistry();
  const contextRepairPolicies = new InMemoryContextRepairPolicyStore();
  const trace = new InMemoryTraceSink();
  const seats = agent({ id: "seats", name: "Seats", instructions: "Pick a free seat.", model: "openai:gpt-4o-mini", memory: { enabled: true, scopes: ["global"], topK: 1 } });
  const app = createOmega({ providers: [createProviderFromModel(seats.spec.model)], memory, contextVersions, contextRepairPolicies, trace, agents: [seats] });

  const [baseline] = await contextVersions.list({ runId: (await app.run("Which seat is free?")).id });
  const reviewed = await contextVersions.capture({ agent: seats.spec, source: "manual", pack: buildContextPack(both, { query: "Which seat is free?" }) });
  const plan = createContextVersionRepairOptimizationPlan(compareContextVersionRepair(baseline!, reviewed, { minAddedRefs: 1 }), { minScoreToPromote: 0.5 });
  const rehearsal = rehearseContextVersionRepairOptimizationPlan(plan, {
    reviewedActionIds: plan.actions.filter((a) => a.status === "review_required").map((a) => a.id),
    completedActionIds: plan.actions.filter((a) => a.kind === "rehearse_repair").map((a) => a.id),
    rehearsalEvidenceRefs: ["rehearsal-1"]
  });
  const application = applyContextVersionRepairPolicy(rehearsal, { actorId: "ops", applicationEvidenceRefs: ["review-1"] });
  const promotion = planContextRepairPolicyPromotion({
    application,
    capture: reviewed, // binds the policy to the org and user of the context it prefers
    status: "promoted"
  });
  const policy = await contextRepairPolicies.save(promotion.createInput!);

  const next = await app.run("Which seat is free?");
  const [shaped] = await contextVersions.list({ runId: next.id });
  const recalled = trace.events.find((event) => event.runId === next.id && event.kind === "memory.recalled");
  return { policy, shaped: shaped!, notices: recalled?.data["repairPolicyNotices"] };
}

if (process.argv[1] === import.meta.filename) console.log((await main()).shaped.repairPolicy);
