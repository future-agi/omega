// Routes that return: a route with returnToSource brings the target's answer back to the agent that
// routed to it, as one more hop, so that agent answers last.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

const model = "openai:gpt-4o-mini";

export const agents = [
  agent({
    id: "lead",
    name: "Lead",
    instructions: "Ask research for the facts, then answer the customer.",
    model,
    tools: [],
    handoffs: ["research"],
    handoffPolicies: [{ toAgentId: "research", returnToSource: true, contextMode: "last" }] // (1)
  }),
  agent({ id: "research", name: "Research", instructions: "Answer the question you are given.", model, tools: [] }) // (2)
];

export async function main(maxHandoffs = 2) {
  const app = createOmega({ providers: [createProviderFromModel(model)], agents });
  return app.run("lead", "Does the Pro plan include SSO?", { maxHandoffs }); // (3)
}

if (process.argv[1] === import.meta.filename) console.log((await main()).content);
