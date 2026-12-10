import { runAgent } from "@omega/core";

export async function main() {
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence." }, // (1)
    "What is the capital of Portugal?"
  );
  console.log(result.content); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
