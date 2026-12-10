// Attio: an agent that finds a company by its domain and adds a note to it. Reads run freely; the note is a
// write, so it waits for approveTool, which here approves notes and refuses every other write.
import { createAttioTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.ATTIO_API_KEY;
  if (!token) throw new Error("Set ATTIO_API_KEY to an Attio API key with the scopes you need.");
  const attio = createAttioTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Crm",
      instructions: "Find the company before you write on it. Add a note only when the user asks for one.",
      model: "openai:gpt-4o-mini",
      tools: attio
    },
    "Find the company with the domain acme.com and add a note: the renewal call is booked for Friday.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "attio_create_note"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "notes are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${String(result.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
