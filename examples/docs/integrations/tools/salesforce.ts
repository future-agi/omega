// Salesforce: an agent that queries Accounts and then asks to rename one. The query runs freely; the
// update waits for approveTool, which here approves updates to Account records and refuses everything else.
// The tools come from the @omega/core package root.
import { runAgent } from "@omega/core";
import { createSalesforceTools } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.SALESFORCE_ACCESS_TOKEN;
  const instanceUrl = env.SALESFORCE_INSTANCE_URL;
  if (!token || !instanceUrl) throw new Error("Set SALESFORCE_INSTANCE_URL and SALESFORCE_ACCESS_TOKEN (an OAuth token from a connected app).");
  const salesforce = createSalesforceTools({ instanceUrl, token }); // (1)

  const result = await runAgent(
    {
      name: "CRM",
      instructions: "Look the record up before you change it. Change only what the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: salesforce
    },
    "Rename the account called Acme Corp to Acme Holdings.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "salesforce_update_record" && request.arguments.sobject === "Account"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "an Account update" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
