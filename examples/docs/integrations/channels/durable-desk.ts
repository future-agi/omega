// The support desk with conversations that survive a restart: the app's memory store is a file,
// and the agent's "session" memory recalls earlier turns of the same session key.
import { FileMemoryStore, agent, createOmega, createProviderFromModel } from "@omega/core";
import type { GatewayBrain } from "@omega/gateway";

export function createDurableBrain(file: string): GatewayBrain {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    memory: new FileMemoryStore(file), // (1)
    agents: [
      agent({
        name: "Support desk",
        instructions: "Answer customers in one sentence.",
        model: "openai:gpt-4o-mini",
        memory: "session" // (2)
      })
    ]
  });
  return {
    async runTurn({ sessionKey, source, text }) {
      const chat = app.session({ id: sessionKey, userId: source.userId }); // (3)
      const result = await chat.run(text);
      return String(result.content);
    }
  };
}
