import { runAgent, structuredResponsesModel } from "@omega/core";

export async function main(baseUrl = "https://api.openai.com/v1", timeoutMs = 60_000) {
  const openai = structuredResponsesModel({
    id: "openai:gpt-4o-mini", // (1)
    model: "gpt-4o-mini",
    baseUrl,
    apiKey: process.env.OPENAI_API_KEY ?? "",
    timeoutMs // (2)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    { providers: [openai] }
  );
  return result.content;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
