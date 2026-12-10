// What the runtime adds on its own near the turn limit: in the last two turns before maxTurns each
// request ends with a [BUDGET] message, and if the last turn still calls tools, one more request
// asks for the final answer with a [FINAL RESPONSE REQUIRED] message.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

const lookUp = tool({
  name: "look_up",
  description: "Look up one fact.",
  inputSchema: { topic: "string" },
  execute: ({ topic }: { topic: string }) => ({ topic, fact: `A fact about ${topic}.` })
});

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    maxTurns: 3, // (1)
    agents: [
      agent({
        name: "Researcher",
        instructions: "Look things up, then answer.",
        model: "openai:gpt-4o-mini",
        tools: [lookUp]
      })
    ]
  });
  return app.run("Tell me about Lisbon, Oporto and Faro."); // (2)
}

if (process.argv[1] === import.meta.filename) console.log(await main());
