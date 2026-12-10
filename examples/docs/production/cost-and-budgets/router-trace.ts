// Cost and budgets: traced runs through two routers, the evidence route optimization reads. OpenAI
// fails two of the four support questions, and the router falls back to Anthropic each time.
import {
  InMemoryTraceSink,
  createProviderFromModel,
  modelRouter,
  runAgent,
  type TraceEvent
} from "@omega/core";

export async function main(): Promise<readonly TraceEvent[]> {
  const trace = new InMemoryTraceSink();
  const routes = () => [
    createProviderFromModel("openai:gpt-4o-mini"),
    createProviderFromModel("anthropic:claude-sonnet-4-6")
  ];
  const support = modelRouter({ id: "support-model", providers: routes() }); // (1)
  const billing = modelRouter({ id: "billing-model", providers: routes() });
  for (let run = 1; run <= 4; run += 1) {
    await runAgent(
      { name: "Support", instructions: "Answer briefly.", model: support.id },
      `Question ${run}: is the store open today?`,
      { providers: [support], trace } // (2)
    );
  }
  await runAgent(
    { name: "Billing", instructions: "Answer briefly.", model: billing.id },
    "Was I charged twice?",
    { providers: [billing], trace }
  );
  return trace.events;
}

if (process.argv[1] === import.meta.filename) await main();
