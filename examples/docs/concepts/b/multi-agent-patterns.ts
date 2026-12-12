// Multi-agent patterns: in a handoff, the model decides which agent works next, and your code
// decides whether the app may follow it. The same triage run is made twice: with no hop allowed
// (maxHandoffs: 0), the handoff is only reported; with one hop, the billing agent answers.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

const model = process.env.OMEGA_MODEL ?? "openai:gpt-4o-mini";

const triage = agent({
  id: "triage",
  name: "Triage desk",
  instructions: "Never answer yourself. Hand billing questions to billing with omega_handoff.",
  model,
  handoffs: ["billing"] // (1)
});
const billing = agent({
  id: "billing",
  name: "Billing",
  instructions: "Answer billing questions in one sentence.",
  model
});

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [triage, billing]
  });
  const runs = [];
  for (const maxHandoffs of [0, 1]) {
    const result = await app.run("triage", "Why was I charged twice?", { maxHandoffs }); // (2)
    const chain = (result.metadata?.handoffChain as string[] | undefined) ?? ["triage"]; // (3)
    const asked = result.handoff ? `, asked for ${result.handoff.toAgentId}` : "";
    console.log(`maxHandoffs ${maxHandoffs}: ${chain.join(" -> ")}${asked}`);
    runs.push(result);
  }
  return runs;
}

if (process.argv[1] === import.meta.filename) await main();
