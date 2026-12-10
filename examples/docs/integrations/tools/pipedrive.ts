// Pipedrive: an agent that looks for a deal and adds a note to it. The search runs freely; the note
// waits for approveTool, which here approves a note of at most 500 characters and refuses every other write,
// including pipedrive_delete_deal.
import { createPipedriveTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.PIPEDRIVE_API_TOKEN;
  const companyDomain = env.PIPEDRIVE_COMPANY_DOMAIN;
  if (!token || !companyDomain) throw new Error("Set PIPEDRIVE_API_TOKEN and PIPEDRIVE_COMPANY_DOMAIN (the acme of acme.pipedrive.com).");
  const pipedrive = createPipedriveTools({ token, companyDomain }); // (1)

  const result = await runAgent(
    {
      name: "Sales",
      instructions: "Find the deal before you change anything. Add notes only to a deal you found.",
      model: "openai:gpt-4o-mini",
      tools: pipedrive
    },
    "Find the Acme renewal deal and note that the customer asked for a discount.",
    {
      approveTool: (request) => {
        const content = request.arguments.content;
        const approved = request.toolName === "pipedrive_add_note"
          && typeof content === "string" && content.length <= 500; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a short note" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
