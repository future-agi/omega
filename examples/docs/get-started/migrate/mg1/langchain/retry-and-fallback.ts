// LangChain's modelRetryMiddleware and modelFallbackMiddleware, as provider wrappers. A retrying
// provider sends a rate-limited request again; a router tries the next vendor when a call fails.
import {
  createProviderFromModel,
  createRetryingModelProvider,
  modelErrorHttpStatus,
  modelRouter,
  runAgent
} from "@omega/core";

const isRateLimited = (error: unknown) => modelErrorHttpStatus(error) === 429;

export async function main() {
  const openai = createRetryingModelProvider(createProviderFromModel("openai:gpt-4o-mini"), {
    maxRetries: 2, // (1)
    isAdditionalReplaySafe: isRateLimited
  });
  const model = modelRouter({
    id: "support-model", // (2)
    providers: [openai, createProviderFromModel("anthropic:claude-sonnet-4-6")]
  });

  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: model.id }, // (3)
    "What is the capital of Portugal?",
    { providers: [model] }
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
