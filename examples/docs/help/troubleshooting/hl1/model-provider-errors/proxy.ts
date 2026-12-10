import { createProviderFromModel, runAgent } from "@omega/core";

export async function main(fetchThroughProxy: typeof fetch) {
  const openai = createProviderFromModel("openai:gpt-4o-mini", {
    fetch: fetchThroughProxy // (1)
  });
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    { providers: [openai] }
  );
  return result.content;
}
