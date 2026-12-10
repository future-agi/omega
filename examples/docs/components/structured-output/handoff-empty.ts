// runJson routes a handoff the way app.run does, and the agent that answers last is held to its own
// output contract. With maxHandoffs: 0 the handoff stays surfaced, the run has no text, and runJson throws.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Hand billing questions to billing.",
        model,
        handoffs: ["billing"] // (1)
      }),
      agent({
        id: "billing",
        name: "Billing",
        instructions: "Resolve billing requests.",
        model,
        output: jsonObjectOutput({ refund: "boolean", reply: "string" }) // (2)
      })
    ]
  });

  const ticket = "I was charged twice for order A-1042.";
  const routed = await app.runJson("triage", ticket); // (3)
  const thrown = await app.runJson("triage", ticket, { maxHandoffs: 0 }).catch((error: Error) => error.message); // (4)
  return { value: routed.value, chain: routed.run.metadata?.handoffChain, thrown };
}

if (process.argv[1] === import.meta.filename) await main();
