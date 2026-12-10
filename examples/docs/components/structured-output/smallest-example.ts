// The smallest structured-output agent: an output contract on the agent, and app.runJson to get a
// validated value back. runJson shows the model the schema, parses the reply and checks it.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

export async function main() {
  const ticketOutput = jsonObjectOutput({
    category: { type: "string", enum: ["billing", "bug", "other"] },
    priority: { type: "integer", minimum: 1, maximum: 3 },
    summary: { type: "string", maxLength: 80 }
  });

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Ticket triage",
        instructions: "Classify the support ticket. Priority 1 is the most urgent.",
        model: "openai:gpt-4o-mini",
        output: ticketOutput
      })
    ]
  });

  const result = await app.runJson("I was charged twice for order A-1042. Please refund one.");
  console.log(JSON.stringify(result.value));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
