// Template: tutorial step 1. A tutorial keeps one file per step in examples/docs/tutorials/<slug>/,
// each a complete program, and each page step includes the lines it adds. One test file,
// checkpoints.test.ts, runs every step and checks its Checkpoint output.
import { runAgent } from "@omega/sdk";

export async function main() {
  const helper = {
    name: "Helper",
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  };
  const result = await runAgent(helper, "What is Omega?");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
