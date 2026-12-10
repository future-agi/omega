import { runAgent } from "@omega/core";

export async function main(signal: AbortSignal = AbortSignal.timeout(60_000)) {
  try {
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
      "What is the capital of Portugal?",
      { run: { signal } } // (1)
    );
    return result.content;
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === "AbortError" || name === "TimeoutError") {
      console.error(`stopped by the run's signal: ${name}`); // (2)
    }
    throw error;
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
