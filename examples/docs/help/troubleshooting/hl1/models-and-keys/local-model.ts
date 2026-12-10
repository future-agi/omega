import { chatCompletionsModel, runAgent } from "@omega/core";

export async function main(baseUrl = "http://localhost:11434/v1") {
  const local = chatCompletionsModel({
    id: "local", // (1)
    baseUrl, // (2)
    model: "qwen2.5:7b-instruct" // (3)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "local" },
    "What is the capital of Portugal?",
    { providers: [local] }
  );
  return result.content;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
