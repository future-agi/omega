// OmegaAppSimulationOptions.agentId: play the same scenario against another agent of the app.
import { agent, createOmega, echoModel } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [echoModel()],
    agents: [
      agent({ name: "Triage", instructions: "Route the request.", model: "echo" }),
      agent({ name: "Billing", instructions: "Answer billing questions.", model: "echo" })
    ]
  });
  const scenario = {
    name: "Refund",
    turns: [{ input: "Refund order A-100.", expectedOutputContains: "A-100" }]
  };

  const byDefault = await app.simulate(scenario); // (1)
  const billing = await app.simulate(scenario, { agentId: "billing" }); // (2)
  return { byDefault, billing };
}

if (process.argv[1] === import.meta.filename) await main();
