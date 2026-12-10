// OmegaAppEvaluationOptions.agentId: run the same suite against another agent of the app. The app's
// default agent is the first one registered.
import { agent, createOmega, echoModel } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [echoModel()],
    agents: [
      agent({ name: "Triage", instructions: "Route the request.", model: "echo" }),
      agent({ name: "Billing", instructions: "Answer billing questions.", model: "echo" })
    ]
  });
  const suite = {
    name: "Echoes the order",
    cases: [{ input: "Order A-100", expectedOutputContains: "A-100" }]
  };

  const byDefault = await app.evaluate(suite); // (1)
  const billing = await app.evaluate(suite, { agentId: "billing" }); // (2)
  const unknown = await app
    .evaluate(suite, { agentId: "refunds" }) // (3)
    .catch((error: Error) => error.message);
  return { byDefault, billing, unknown };
}

if (process.argv[1] === import.meta.filename) await main();
