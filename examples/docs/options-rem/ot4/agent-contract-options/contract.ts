// AgentContractOptions: createAgentContract(agent, options) checks what the spec names against the
// registries you pass. Anything you leave out is recorded as declared, and never as missing.
import {
  ProviderRegistry,
  SkillRegistry,
  ToolRegistry,
  agent,
  createAgentContract,
  echoModel,
  tool
} from "@omega/core";

const lookupTicket = tool({
  name: "lookup_ticket",
  description: "Read a support ticket by id.",
  inputSchema: { id: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ id }: { id: string }) => ({ id, text: "Login fails with a 500." })
});
const desk = agent({
  name: "Support desk",
  instructions: "Answer support tickets.",
  model: "echo",
  tools: ["lookup_ticket", "refund_order"],
  skills: ["tone-guide"],
  handoffs: ["billing"],
  sandbox: { mode: "local", root: ".omega/workspace", network: "none" }
});
const billing = agent({ name: "Billing", instructions: "Handle billing.", model: "echo" });

export function main() {
  const declared = createAgentContract(desk.spec); // (1)
  const checked = createAgentContract(desk.spec, {
    providers: new ProviderRegistry().register(echoModel()), // (2)
    tools: new ToolRegistry().register(lookupTicket), // (3)
    skills: new SkillRegistry().register({
      name: "tone-guide",
      version: "1.0.0",
      description: "House tone for replies."
    }),
    agents: [billing.spec], // (4)
    generatedAt: "2026-09-25T09:00:00.000Z" // (5)
  });
  const later = createAgentContract(desk.spec, { generatedAt: "2026-09-26T09:00:00.000Z" });
  return { declared, checked, later };
}

if (process.argv[1] === import.meta.filename) console.log(main());
