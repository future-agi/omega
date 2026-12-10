// OmegaStructuredOutputSpec: `schema`, `description` and `parse`. The schema is shown to the model
// and checked; the description adds a line to the contract; parse turns the checked JSON into your
// value.
import {
  agent,
  createOmega,
  createProviderFromModel,
  type OmegaStructuredOutputSpec
} from "@omega/core";

interface Refund {
  readonly orderId: string;
  readonly amountUsd: number;
  readonly needsReview: boolean;
}

export async function main() {
  const refundOutput: OmegaStructuredOutputSpec<Refund> = {
    schema: {
      type: "object",
      properties: { orderId: { type: "string" }, amountCents: { type: "integer", minimum: 1 } },
      required: ["orderId", "amountCents"],
      additionalProperties: false
    }, // (1)
    description: "The refund to issue. amountCents is in US cents.", // (2)
    parse: (json) => {
      const { orderId, amountCents } = json as { orderId: string; amountCents: number };
      return { orderId, amountUsd: amountCents / 100, needsReview: amountCents > 5000 }; // (3)
    }
  };

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Refunds",
        instructions: "Read the refund request.",
        model: "openai:gpt-4o-mini",
        output: refundOutput
      })
    ]
  });
  return app.runJson("Refund 42.50 dollars on order A-1042.");
}

if (process.argv[1] === import.meta.filename) await main();
