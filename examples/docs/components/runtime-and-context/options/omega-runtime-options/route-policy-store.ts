// OmegaRuntimeOptions: `routePolicyStore`. Traced router runs become a route recommendation; once a
// policy from it is promoted, the runtime sends the agent straight to the provider it ranks first.
import {
  InMemoryModelRoutePolicyStore,
  InMemoryTraceSink,
  createModelRouteOptimizationRecommendation,
  createProviderFromModel,
  modelRouter,
  runAgent
} from "@omega/core";

export async function main() {
  const openai = createProviderFromModel("openai:gpt-4o-mini");
  const anthropic = createProviderFromModel("anthropic:claude-sonnet-4-6");
  const router = modelRouter({ id: "support-model", providers: [openai, anthropic] });
  const providers = [router, openai, anthropic];
  const agent = { name: "Support", instructions: "Answer briefly.", model: router.id };
  const trace = new InMemoryTraceSink();
  for (let run = 0; run < 3; run += 1) {
    await runAgent(agent, "Is the store open today?", { providers, trace }); // (1)
  }

  const store = new InMemoryModelRoutePolicyStore();
  const recommendation = createModelRouteOptimizationRecommendation(trace.events); // (2)
  const candidate = await store.save({ recommendation });
  const before = await runAgent(agent, "Is the store open today?", {
    providers,
    routePolicyStore: store // (3)
  });
  await store.promote(candidate.id); // (4)
  const after = await runAgent(agent, "Is the store open today?", {
    providers,
    routePolicyStore: store
  });

  console.log(`recommendation: ${recommendation.action}`);
  const [top] = recommendation.routePriorities;
  console.log(`first route: ${top?.providerId} (priority ${top?.priority})`);
  return { recommendation, before, after };
}

if (process.argv[1] === import.meta.filename) await main();
