// Migrate from the OpenAI Agents SDK: `agent.asTool()`. The manager keeps control and calls a
// specialist through an ordinary tool whose body runs the specialist agent.
import { agent, runAgent, tool } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const spanishAgent = agent({
    name: "Spanish agent",
    instructions: "You translate the user's message to Spanish.",
    model,
    tools: []
  });
  const translateToSpanish = tool({
    name: "translate_to_spanish",
    description: "Translate the user's message to Spanish.",
    inputSchema: { text: "string" },
    execute: async ({ text }: { text: string }) => {
      const run = await runAgent(spanishAgent, text); // (1)
      return { spanish: String(run.content) };
    }
  });

  const orchestrator = agent({
    name: "Orchestrator",
    instructions: "You are a translation agent. Use the tools given to you to translate.",
    model,
    tools: [translateToSpanish]
  });
  const result = await runAgent(orchestrator, "Say 'Hello, how are you?' in Spanish.");
  console.log(result.content); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
