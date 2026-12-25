// OmegaSessionOptions.maxHandoffs: how many handoffs one session run may route.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-6-luna")],
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Hand billing questions to billing.",
        model: "openai:gpt-6-luna",
        handoffs: ["billing"]
      }),
      agent({
        id: "billing",
        name: "Billing",
        instructions: "Answer billing questions.",
        model: "openai:gpt-6-luna"
      })
    ]
  });
  const chat = app.session({ id: "desk-7" });

  const surfaced = await chat.run("I was charged twice.", { maxHandoffs: 0 }); // (1)
  const routed = await chat.run("I was charged twice.", { maxHandoffs: 1 }); // (2)
  return { surfaced, routed };
}

if (process.argv[1] === import.meta.filename) await main();
