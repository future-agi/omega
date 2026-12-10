// A session applies the same identity to every run it makes. It does not carry the conversation:
// with memory off, the second run's model sees only the system prompt and the new message.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [agent({ name: "Helper", instructions: "Answer briefly.", model })]
  });
  const session = app.session({ id: "chat-1", userId: "user-7", metadata: { plan: "pro" } }); // (1)
  const first = await session.run("My name is Ada.");
  const second = await session.run("What is my name?"); // (2)
  console.log(`sessions: ${first.sessionId}, ${second.sessionId}`);
  console.log(`second answer: ${second.content}`);
  return { first, second };
}

if (process.argv[1] === import.meta.filename) await main();
