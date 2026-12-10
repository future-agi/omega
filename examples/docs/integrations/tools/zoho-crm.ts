// Zoho CRM: an agent that finds a lead by email, reads its notes and, after approval, adds a note. Reads run
// freely; every write waits for approveTool, which here approves only a note and refuses everything else.
import { createZohoCrmTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.ZOHO_CRM_ACCESS_TOKEN;
  if (!token) throw new Error("Set ZOHO_CRM_ACCESS_TOKEN to a Zoho OAuth access token with CRM record and note scopes.");
  const zoho = createZohoCrmTools({ accessToken: token, dataCenter: "eu", allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Sales",
      instructions: "Find the lead the user names, read its notes, and add a note only when asked.",
      model: "openai:gpt-4o-mini",
      tools: zoho
    },
    "Find the lead ana@example.com, check its notes and add a note that she asked for pricing and we follow up Friday.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "zoho_crm_add_note"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a note" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
