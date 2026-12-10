// Any server that speaks OpenAI's Chat Completions API: a gateway, vLLM, LM Studio, Ollama or a
// hosted vendor without a `vendor:` prefix. The provider's `id` is the name the agent uses.
import { chatCompletionsModel, runAgent } from "@omega/core";

export async function main(baseUrl = "https://llm.internal.example/v1") {
  const endpoint = chatCompletionsModel({
    id: "my-endpoint", // (1)
    baseUrl, // (2)
    model: "qwen2.5-7b-instruct", // (3)
    apiKey: process.env.MY_ENDPOINT_KEY ?? "" // (4)
  });

  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: endpoint.id },
    "What is the capital of Portugal?",
    { providers: [endpoint] } // (5)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
