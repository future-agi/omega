// Xero: an agent lists the authorised invoices and then asks to draft an invoice for a contact. Listing runs
// freely; the draft waits for approveTool, which here approves a draft invoice and refuses everything else.
import { createXeroTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.XERO_ACCESS_TOKEN;
  const tenantId = env.XERO_TENANT_ID;
  if (!token || !tenantId) throw new Error("Set XERO_TENANT_ID (the organisation's UUID) and XERO_ACCESS_TOKEN (an OAuth 2.0 access token with the accounting.invoices, accounting.contacts and accounting.settings scopes).");
  const xero = createXeroTools({ tenantId, token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Bookkeeper",
      instructions: "List the authorised invoices. Draft an invoice only for a contact the user names.",
      model: "openai:gpt-4o-mini",
      tools: xero
    },
    "List the authorised invoices, then draft an invoice for contact bbbbbbbb-0000-0000-0000-000000000002: one hour of consulting at 50.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "xero_create_invoice"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a draft is not sent" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
