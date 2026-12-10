// isTransient decides which failures are worth another attempt; isAdditionalReplaySafe decides
// which ones are safe to send again. A failure is retried only when both say yes.
import {
  createProviderFromModel,
  createRetryingModelProvider,
  isTransientModelError,
  modelErrorHttpStatus,
  runAgent
} from "@omega/core";

export async function main() {
  const openai = createRetryingModelProvider(createProviderFromModel("openai:gpt-4o-mini"), {
    maxRetries: 2,
    isTransient: (error) => isTransientModelError(error) && modelErrorHttpStatus(error) !== 500, // (1)
    isAdditionalReplaySafe: (error) => [429, 503].includes(modelErrorHttpStatus(error) ?? 0) // (2)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: openai.id },
    "What is the capital of Portugal?",
    { providers: [openai] }
  );
}

if (process.argv[1] === import.meta.filename) await main();
