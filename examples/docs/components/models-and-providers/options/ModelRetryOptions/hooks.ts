// onRetry and onRetryResume bracket each wait, so a UI can say "waiting" and then take it back.
// `sleep` does the waiting itself.
import { createProviderFromModel, createRetryingModelProvider, modelErrorHttpStatus, runAgent } from "@omega/core";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function main(status: (line: string) => void = console.log, sleep = wait) {
  const openai = createRetryingModelProvider(createProviderFromModel("openai:gpt-4o-mini"), {
    isAdditionalReplaySafe: (error) => modelErrorHttpStatus(error) === 429,
    onRetry: ({ attempt, delayMs }) => status(`retry ${attempt} in ${delayMs} ms`), // (1)
    sleep, // (2)
    onRetryResume: ({ attempt }) => status(`retry ${attempt}: sending`) // (3)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: openai.id },
    "What is the capital of Portugal?",
    { providers: [openai] }
  );
}

if (process.argv[1] === import.meta.filename) await main();
