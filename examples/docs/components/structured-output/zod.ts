// A Zod schema as the output contract: the model is shown its JSON Schema, and the reply is checked by
// the JSON Schema and then by Zod itself, whose output is the typed value.
import { agent, createOmega, createProviderFromModel, structuredOutput } from "@omega/core";
import { z } from "zod/v4";

export async function main() {
  const Refund = z
    .object({
      orderId: z.string().regex(/^A-\d+$/),
      lines: z.array(z.number().int().positive()),
      totalCents: z.number().int()
    })
    .refine((refund) => refund.lines.reduce((sum, line) => sum + line, 0) === refund.totalCents, {
      message: "totalCents must equal the sum of lines",
      path: ["totalCents"]
    }); // (1)

  const refundOutput = structuredOutput(Refund, {
    jsonSchema: z.toJSONSchema(Refund), // (2)
    description: "The refund to issue, in US cents."
  });

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [agent({ name: "Refunds", instructions: "Read the refund request.", model: "openai:gpt-4o-mini" })]
  });

  const result = await app.runJson("Refund order A-1042: 1250 and 3000 cents.", { output: refundOutput }); // (3)
  const refund: z.infer<typeof Refund> = result.value; // (4)
  return { refund, repairs: result.repairs };
}
