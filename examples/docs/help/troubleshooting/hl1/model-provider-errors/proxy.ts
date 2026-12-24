import { createProviderFromModel, runAgent } from "@omega/core";

export async function main(fetchThroughProxy: typeof fetch) {
  const openai = createProviderFromModel("openai:gpt-6-luna", {
    fetch: fetchThroughProxy // (1)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-6-luna" },
    "What is the capital of Portugal?",
    { providers: [openai] }
  );
  return result.content;
}
