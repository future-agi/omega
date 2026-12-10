// Test agent code with no key: register an echo model under the id your agent already uses. Echo
// answers "Echo: " plus the last user message, with no network.
import { echoModel, runAgent } from "@omega/core";

export async function main() {
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: "openai:gpt-4o-mini" },
    "What is the capital of Portugal?",
    { providers: [echoModel("openai:gpt-4o-mini")] } // (1)
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
