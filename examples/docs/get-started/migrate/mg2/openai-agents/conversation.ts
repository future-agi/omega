// Migrate from the OpenAI Agents SDK: a `session` that replays the conversation. Here the session
// fixes the run identity, and you carry the earlier turns yourself with the run option `history`.
import { agent, createOmega, createProviderFromModel, type Message } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Assistant",
        instructions: "Reply very concisely.",
        model: "openai:gpt-4o-mini",
        tools: []
      })
    ]
  });
  const session = app.session({ id: "conversation-123", userId: "user-1" }); // (1)
  let history: Message[] = []; // (2)

  for (const input of ["What city is the Golden Gate Bridge in?", "What state is it in?"]) {
    const result = await session.run(input, { history });
    history = result.messages.filter((message) => message.role !== "system"); // (3)
    console.log(`${input} -> ${result.content}`);
  }
  return history;
}

if (process.argv[1] === import.meta.filename) await main();
