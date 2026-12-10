// The brain every channel example on these pages uses: an agent that keeps one conversation per
// gateway session key. Build it inside main(), so the model provider picks up the test's replay.
import { agent, createOmega, createProviderFromModel, type Message } from "@omega/core";
import type { GatewayBrain } from "@omega/gateway";

export function createSupportBrain(): GatewayBrain {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Support desk",
        instructions: "Answer customers in one sentence.",
        model: "openai:gpt-4o-mini"
      })
    ]
  });
  const conversations = new Map<string, Message[]>(); // (1)
  return {
    async runTurn({ sessionKey, source, text }) { // (2)
      const history = conversations.get(sessionKey) ?? [];
      const result = await app.run(text, { sessionId: sessionKey, userId: source.userId, history });
      conversations.set(sessionKey, result.messages.filter((message) => message.role !== "system"));
      return String(result.content); // (3)
    }
  };
}
