// Fall back from one vendor to another. The router is itself a provider: the agent names the
// router's id, and each model call tries the routes in order until one answers.
import { createProviderFromModel, InMemoryTraceSink, modelRouter, runAgent } from "@omega/core";

export async function main() {
  const router = modelRouter({
    id: "support-model", // (1)
    providers: [
      createProviderFromModel("openai:gpt-4o-mini"), // (2)
      createProviderFromModel("anthropic:claude-sonnet-4-6")
    ]
  });

  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: router.id },
    "What is the capital of Portugal?",
    { providers: [router], trace }
  );
  const responded = trace.events.find((event) => event.kind === "model.responded"); // (3)
  console.log(`answered by ${JSON.stringify(responded?.data.modelRouter)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
