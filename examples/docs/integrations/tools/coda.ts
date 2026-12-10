// Coda: an agent that lists a table's rows and updates one row's status. Reads run freely; every write waits
// for approveTool, which here approves a row update and refuses everything else, deletes included.
import { createCodaTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.CODA_API_TOKEN;
  if (!token) throw new Error("Set CODA_API_TOKEN to a Coda API token.");
  const coda = createCodaTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Planner",
      instructions: "The tasks live in doc DOC1, table grid-tasks. List its rows, then change only the row the user names.",
      model: "openai:gpt-4o-mini",
      tools: coda
    },
    "Set the status of \"Fix login\" to Done.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "coda_update_row"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a row update can be undone in Coda" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
