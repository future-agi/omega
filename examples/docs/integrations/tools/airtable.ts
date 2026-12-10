// Airtable: an agent that checks whether a lead exists and adds it. The read runs freely; the write
// waits for approveTool, which here approves a create of at most three records and refuses the rest.
import { createAirtableTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.AIRTABLE_TOKEN;
  if (!token) throw new Error("Set AIRTABLE_TOKEN to a personal access token with data.records:read and data.records:write.");
  const airtable = createAirtableTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Leads",
      instructions: "Look for the lead before you add it. Add it only if it is missing.",
      model: "openai:gpt-4o-mini",
      tools: airtable
    },
    "In base appFixture0000001, table Leads: add Grace Hopper with status New unless she is already there.",
    {
      approveTool: (request) => {
        const records = request.arguments.records;
        const approved = request.toolName === "airtable_create_records"
          && Array.isArray(records) && records.length <= 3; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a small create" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
