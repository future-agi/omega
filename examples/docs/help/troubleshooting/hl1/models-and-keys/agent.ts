import { runAgent } from "@omega/core";

export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model }, // (1)
    "What is the capital of Portugal?"
  );
  return result.content;
}

if (process.argv[1] === import.meta.filename) console.log(await main(process.argv[2]));
