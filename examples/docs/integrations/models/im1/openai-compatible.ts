import { chatCompletionsModel, runAgent } from "@omega/core";

export async function main(baseUrl = "http://localhost:11434/v1", model = "qwen2.5:0.5b") {
  const local = chatCompletionsModel({
    id: "local", // (1)
    baseUrl, // (2)
    model // (3)
  });

  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: local.id },
    "What is the capital of Portugal?",
    { providers: [local] } // (4)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
