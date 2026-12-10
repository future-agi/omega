// Supabase: an agent reads the open tickets in a table, then adds a row. The read runs freely; the insert waits for
// approveTool, which here approves inserts and refuses every other write, deletes included.
/// <reference lib="dom.iterable" />
import { createSupabaseTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const projectUrl = env.SUPABASE_URL;
  const token = env.SUPABASE_KEY;
  if (!projectUrl || !token) throw new Error("Set SUPABASE_URL to https://<ref>.supabase.co and SUPABASE_KEY to a user JWT or an anon key.");
  const supabase = createSupabaseTools({ projectUrl, token }); // (1)

  const result = await runAgent(
    {
      name: "Data",
      instructions: "Read the open tickets before you write anything. Add only the ticket the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: supabase
    },
    "List the open tickets, then add a ticket titled: renewal quote for Ada.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "supabase_insert"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "inserts are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
