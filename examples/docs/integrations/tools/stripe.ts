// Stripe: an agent that looks up a payment and refunds part of it. Reads run freely; every write
// waits for approveTool, which here approves each refund call of at most $50 (a per-call limit, not a
// running total) and refuses everything else.
import { createStripeTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("Set STRIPE_SECRET_KEY to a test-mode restricted key (rk_test_...) with least privilege.");
  const stripe = createStripeTools({ token: key }); // (1)

  const result = await runAgent(
    {
      name: "Billing",
      instructions: "Check the payment before you refund it. Refund only what the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: stripe
    },
    "Payment pi_3PqR8s was charged twice. Refund $25 of it as a duplicate.",
    {
      approveTool: (request) => {
        const amount = request.arguments.amount;
        const approved = request.toolName === "stripe_create_refund"
          && typeof amount === "number" && amount <= 5_000; // (2) cents
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "within the refund limit" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
