// fallbackOnError: true (the default) tries the next route when one throws; false stops at the
// first failure. When every route fails, the router throws one error listing each failure.
import { createProviderFromModel, modelRouter, runAgent } from "@omega/core";

export async function main(fallbackOnError: boolean) {
  const router = modelRouter({
    id: "support-model",
    providers: [
      createProviderFromModel("openai:gpt-4o-mini"),
      createProviderFromModel("anthropic:claude-sonnet-4-6")
    ],
    fallbackOnError // (1)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: router.id },
    "What is the capital of Portugal?",
    { providers: [router] }
  );
}

if (process.argv[1] === import.meta.filename) await main(true);
