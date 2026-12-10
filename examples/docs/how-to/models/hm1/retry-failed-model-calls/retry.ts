// How-to "Retry failed model calls": an agent whose OpenAI calls are sent again after a 429, with
// the agent itself unchanged. Each `### Step` of the page
// (docs/public-docs/how-to/models/retry-failed-model-calls.md) includes one range, in page order.
import {
  agent,
  createOmega,
  createProviderFromModel,
  createRetryingModelProvider,
  modelErrorHttpStatus,
  runAgent
} from "@omega/core";

// Step 1: name the failures that are safe to send again.
export const isRateLimited = (error: unknown) => {
  const message = String((error as Error)?.message);
  return modelErrorHttpStatus(error) === 429 && !message.includes("insufficient_quota"); // (1)
};

// Step 2: wrap the provider for a model string.
export function withRetry(model: string) {
  return createRetryingModelProvider(createProviderFromModel(model), {
    maxRetries: 3, // (1)
    isAdditionalReplaySafe: isRateLimited, // (2)
    onRetry: ({ attempt, delayMs }) => console.log(`retry ${attempt} in ${delayMs} ms`) // (3)
  });
}

// Step 3: run the agent as it is, with the wrapper.
export async function main() {
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    { providerFromModel: withRetry } // (1)
  );
  console.log(result.content);
  return result;
}

// Variation: an app registers the wrapped provider under the id its agents already name.
export function retryingApp() {
  const helper = agent({
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini" // (1)
  });
  return createOmega({ providers: [withRetry("openai:gpt-4o-mini")], agents: [helper] });
}

// Variation: a slower schedule, with waits of 1, 2, then 3 seconds.
export function withSlowerRetry(model: string) {
  return createRetryingModelProvider(createProviderFromModel(model), {
    isAdditionalReplaySafe: isRateLimited,
    baseDelayMs: 1_000, // (1)
    maxDelayMs: 3_000, // (2)
    onRetry: ({ attempt, delayMs }) => console.log(`retry ${attempt} in ${delayMs} ms`),
    onRetryResume: ({ attempt }) => console.log(`retry ${attempt} sent`) // (3)
  });
}

if (process.argv[1] === import.meta.filename) await main();
