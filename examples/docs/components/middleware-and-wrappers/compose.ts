// Wrappers nest, and the order decides what happens. Retry inside the router retries OpenAI before
// falling back; retry outside the router retries only when every route has failed.
import {
  createProviderFromModel,
  createRetryingModelProvider,
  modelErrorHttpStatus,
  modelRouter,
  runAgent,
  type ModelProvider
} from "@omega/core";

const retryOn503 = (provider: ModelProvider) =>
  createRetryingModelProvider(provider, {
    maxRetries: 1,
    isAdditionalReplaySafe: (error) => modelErrorHttpStatus(error) === 503 // (1)
  });

export async function main(order: "retry-then-fallback" | "fallback-first") {
  const openai = createProviderFromModel("openai:gpt-6-luna", { retry: false });
  const anthropic = createProviderFromModel("anthropic:claude-sonnet-4-6", { retry: false });
  const model = order === "retry-then-fallback"
    ? modelRouter({ id: "support-model", providers: [retryOn503(openai), anthropic] }) // (2)
    : retryOn503(modelRouter({ id: "support-model", providers: [openai, anthropic] })); // (3)
  return runAgent(
    { name: "Support", instructions: "Answer briefly.", model: model.id },
    "Is the store open today?",
    { providers: [model] }
  );
}

if (process.argv[1] === import.meta.filename) await main("retry-then-fallback");
