// DefineAgentOptions: `memory`. The "session" preset recalls from the session and agent scopes and
// writes each turn, so a second run in the same session sees the first one.
import { agent, createOmega, createProviderFromModel, InMemoryMemoryStore } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const store = new InMemoryMemoryStore();
  const assistant = agent({
    name: "Assistant",
    instructions: "Answer briefly.",
    model,
    memory: "session" // (1)
  });
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    memory: store,
    agents: [assistant]
  });

  const first = await app.run("My order number is A-1042.", { sessionId: "chat-7" });
  const second = await app.run("Which order did I mention?", { sessionId: "chat-7" }); // (2)
  return { policy: assistant.spec.memory, first, second, stored: await store.list() };
}

if (process.argv[1] === import.meta.filename) await main();
