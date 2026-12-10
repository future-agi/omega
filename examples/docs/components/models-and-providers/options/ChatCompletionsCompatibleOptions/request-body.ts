// Fields that change the request body: a strict local server that rejects unknown fields, and a
// gateway with its own request fields in front of a reasoning model.
import { chatCompletionsModel, runAgent } from "@omega/core";

export const strictServer = () =>
  chatCompletionsModel({
    id: "strict-local",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-7b-instruct",
    streamOptions: null // (1)
  });

export const gateway = () =>
  chatCompletionsModel({
    id: "gateway",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen3-32b",
    reasoningEffort: "medium", // (2)
    extraBody: { priority: "batch" }, // (3)
    requestThinkingDisableExtraBody: { thinking: "off" } // (4)
  });

export async function main() {
  const results = [];
  for (const provider of [strictServer(), gateway()]) {
    const agent = { name: "Helper", instructions: "Answer in one sentence.", model: provider.id };
    results.push(await runAgent(agent, "Capital of Portugal?", { providers: [provider] }));
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
