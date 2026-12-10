// HubSpot: an agent finds a contact and adds a note to it. The search runs freely; the note waits for
// approveTool, which here approves notes and refuses every other write, archiving included.
/// <reference lib="dom.iterable" />
import { createHubSpotTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.HUBSPOT_ACCESS_TOKEN;
  if (!token) throw new Error("Set HUBSPOT_ACCESS_TOKEN to a private app token with CRM read and write scopes.");
  const hubspot = createHubSpotTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Crm",
      instructions: "Find the contact before you write anything. Add only the note the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: hubspot
    },
    "Find the contact ada@example.com and add the note: asked for a renewal quote.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "hubspot_create_note"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "notes are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
