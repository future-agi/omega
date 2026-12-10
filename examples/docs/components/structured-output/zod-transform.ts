// A Zod schema with a .transform() as the output contract. The transform has no JSON Schema of its
// own, so the model is shown the schema's input side: the JSON it writes, before Zod turns it into
// the value.
import { agent, createOmega, createProviderFromModel, structuredOutput } from "@omega/core";
import { z } from "zod/v4";

export async function main() {
  const Amount = z
    .object({ cents: z.number().int() })
    .transform((amount) => ({ usd: amount.cents / 100 })); // (1)

  const amountOutput = structuredOutput(Amount, {
    jsonSchema: z.toJSONSchema(Amount, { io: "input" }) // (2)
  });

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [agent({ name: "Refunds", instructions: "Read the refund amount.", model: "openai:gpt-4o-mini" })]
  });

  const result = await app.runJson("Refund 42.50 dollars.", { output: amountOutput });
  const amount: { usd: number } = result.value; // (3)
  return { amount, json: result.json };
}
