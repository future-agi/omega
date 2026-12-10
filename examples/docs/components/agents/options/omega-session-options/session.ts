// OmegaSessionOptions: a session applies one id, user and metadata to every run through it. It
// does not replay earlier turns: with memory off, each run shows the model only its own input.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({ id: "support", name: "Support", instructions: "Answer briefly.", model }),
      agent({ id: "billing", name: "Billing", instructions: "Answer billing questions.", model })
    ]
  });

  const chat = app.session({
    id: "chat-7", // (1)
    agentId: "billing", // (2)
    userId: "user-42",
    metadata: { channel: "web" }
  });
  const first = await chat.run("My order number is A-1042.");
  const second = await chat.run("Which order did I mention?", { metadata: { retry: true } }); // (3)
  return { sessionId: chat.id, first, second };
}

if (process.argv[1] === import.meta.filename) await main();
