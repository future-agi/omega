// OmegaAppStructuredRunOptions: `output`, and the run options runJson shares with app.run. A call's
// `output` replaces the agent's contract for that call, in the prompt and in validation.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({
        id: "triage",
        name: "Ticket triage",
        instructions: "Classify the support ticket.",
        model,
        output: jsonObjectOutput({
          category: { type: "string", enum: ["billing", "bug", "other"] }
        })
      })
    ]
  });
  const ticket = "The export button does nothing since this morning.";

  const agentContract = await app.runJson(ticket);
  const priorityOnly = await app.runJson(ticket, {
    output: jsonObjectOutput({ priority: { type: "integer", minimum: 1, maximum: 3 } }), // (1)
    sessionId: "ticket-7", // (2)
    metadata: { queue: "support" }
  });
  return { agentContract, priorityOnly };
}

if (process.argv[1] === import.meta.filename) await main();
