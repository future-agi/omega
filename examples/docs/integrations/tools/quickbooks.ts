// QuickBooks Online: an agent finds the unpaid invoices of one customer and emails a reminder for one of
// them. Reads run freely; sending an invoice emails a customer, so the runtime asks approveTool first,
// and this policy approves only quickbooks_send_invoice for an invoice id it was told about.
import { createQuickBooksTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.QUICKBOOKS_ACCESS_TOKEN;
  const realmId = env.QUICKBOOKS_REALM_ID;
  if (!token || !realmId) throw new Error("Set QUICKBOOKS_ACCESS_TOKEN and QUICKBOOKS_REALM_ID (a sandbox company's access token and id).");
  const quickbooks = createQuickBooksTools({ token, realmId, environment: "sandbox", allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Collections",
      instructions: "Find the customer's unpaid invoices. Send a reminder for the oldest one only.",
      model: "openai:gpt-4o-mini",
      tools: quickbooks
    },
    "Remind Sonnenschein Family Store about their oldest unpaid invoice.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "quickbooks_send_invoice" && request.arguments.invoiceId === "130"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a reminder for the oldest invoice" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
