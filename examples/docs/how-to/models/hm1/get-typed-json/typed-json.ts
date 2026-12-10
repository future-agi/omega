// How-to "Get typed JSON": a support ticket classified into a TypeScript object that has passed a
// JSON Schema check. Each `### Step` of the page (docs/public-docs/how-to/models/get-typed-json.md)
// includes one range, in page order.
import {
  agent,
  createOmega,
  createProviderFromModel,
  jsonObjectOutput,
  type OmegaApp
} from "@omega/core";

// Step 1: write the type, and the contract that checks it.
export interface Ticket {
  category: "billing" | "bug" | "other";
  priority: 1 | 2 | 3;
  summary: string;
}

export const ticketOutput = jsonObjectOutput<Ticket>(
  {
    category: { type: "string", enum: ["billing", "bug", "other"] },
    priority: { type: "integer", minimum: 1, maximum: 3 },
    summary: { type: "string", maxLength: 80 }
  },
  { parse: (json) => json as unknown as Ticket } // (1)
);

// Step 2: give the contract to the agent.
export function triageApp(): OmegaApp {
  return createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Ticket triage",
        instructions: "Classify the support ticket. Priority 1 is the most urgent.",
        model: "openai:gpt-4o-mini",
        output: ticketOutput // (1)
      })
    ]
  });
}

// Step 3: ask for the JSON. A bad reply goes back to the model once, with its errors.
export async function triage(app: OmegaApp, ticket: string): Promise<Ticket> {
  const result = await app.runJson<Ticket>(ticket); // (1)
  if (result.repairs > 0) console.log(`repair turns: ${result.repairs}`); // (2)
  return result.value;
}

// Step 4: use the value as a Ticket.
export async function main() {
  const ticket = await triage(triageApp(), "I was charged twice for order A-1042. Refund one.");
  console.log(`${ticket.category}, priority ${ticket.priority}: ${ticket.summary}`); // (1)
  return ticket;
}

// Variation: a contract for one call. The value's type comes from the contract you pass.
export const urgencyOutput = jsonObjectOutput<{ urgent: boolean }>(
  { urgent: "boolean" },
  { parse: (json) => json as unknown as { urgent: boolean } }
);

export async function isUrgent(app: OmegaApp, ticket: string): Promise<boolean> {
  const { value } = await app.runJson(ticket, { output: urgencyOutput }); // (1)
  return value.urgent;
}

// Variation: an optional field, and a list of objects.
export interface Refund {
  orders: { id: string; amount: number }[];
  reason?: string;
}

export const refundOutput = jsonObjectOutput<Refund>(
  {
    orders: [{ id: "string", amount: "number" }], // (1)
    reason: { type: "string", description: "Why the customer wants a refund." } // (2)
  },
  { required: ["orders"], parse: (json) => json as unknown as Refund } // (3)
);

if (process.argv[1] === import.meta.filename) await main();
