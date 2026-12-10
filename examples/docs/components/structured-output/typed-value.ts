// runJson's type parameter types `result.value` without a `parse` function. It is a cast: runJson
// checks the reply against the schema, never against the TypeScript type.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

interface Ticket {
  readonly category: "billing" | "bug" | "other";
  readonly priority: 1 | 2 | 3;
  readonly summary: string;
}

export async function main() {
  const app = triageApp(); // the smallest example's agent and contract
  const result = await app.runJson<Ticket>("I was charged twice for order A-1042."); // (1)
  const ticket: Ticket = result.value; // (2)
  return { ticket, urgent: ticket.priority === 1 };
}

function triageApp() {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Ticket triage",
        instructions: "Classify the support ticket. Priority 1 is the most urgent.",
        model: "openai:gpt-4o-mini",
        output: jsonObjectOutput({
          category: { type: "string", enum: ["billing", "bug", "other"] },
          priority: { type: "integer", minimum: 1, maximum: 3 },
          summary: { type: "string", maxLength: 80 }
        })
      })
    ]
  });
}

if (process.argv[1] === import.meta.filename) await main();
