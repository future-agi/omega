// Retry rate-limited calls. A built-in provider never marks its own failures as safe to send again,
// so name the ones that are: a 429 is refused before the vendor does any work.
import { createProviderFromModel, createRetryingModelProvider, modelErrorHttpStatus, runAgent } from "@omega/core";

const isRateLimited = (error: unknown) => modelErrorHttpStatus(error) === 429;

export async function main() {
  const openai = createRetryingModelProvider(createProviderFromModel("openai:gpt-4o-mini"), {
    maxRetries: 3, // (1)
    isAdditionalReplaySafe: isRateLimited, // (2)
    onRetry: ({ attempt, delayMs }) => console.log(`retry ${attempt} in ${delayMs} ms`) // (3)
  });

  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: openai.id }, // (4)
    "What is the capital of Portugal?",
    { providers: [openai] }
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
