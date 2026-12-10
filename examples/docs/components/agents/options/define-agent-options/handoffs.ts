// DefineAgentOptions: `handoffs` and `handoffPolicies`. The triage agent may hand off to billing
// and security. app.run routes a handoff unless the call sets maxHandoffs: 0, and routes a route
// whose policy requires approval only when an approveHandoff run option approves it; this one has none.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({
        id: "triage",
        name: "Triage",
        instructions: "Route each request to the right desk.",
        model,
        handoffs: ["billing", "security"], // (1)
        handoffPolicies: [{ toAgentId: "security", requireApproval: true }] // (2)
      }),
      agent({ id: "billing", name: "Billing", instructions: "Resolve billing requests.", model }),
      agent({ id: "security", name: "Security", instructions: "Handle account security.", model })
    ]
  });

  const charged = "I was charged twice.";
  const reported = await app.run("triage", charged, { maxHandoffs: 0 }); // (3)
  const routed = await app.run("triage", charged, { maxHandoffs: 1 }); // (4)
  const takeover = "Someone took over my account.";
  const blocked = await app.run("triage", takeover, { maxHandoffs: 1 }); // (5)
  return { reported, routed, blocked };
}

if (process.argv[1] === import.meta.filename) await main();
