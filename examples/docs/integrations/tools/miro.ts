// Miro: an agent that reads the sticky notes on a board and adds a summary note. Reads run freely;
// the write waits for approveTool, which here approves a new sticky note and refuses everything else
// (a delete included).
import { createMiroTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.MIRO_ACCESS_TOKEN;
  if (!token) throw new Error("Set MIRO_ACCESS_TOKEN to a Miro access token with boards:read and boards:write scopes.");
  const miro = createMiroTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Facilitator",
      instructions: "Read the sticky notes on the board, then add one sticky note that summarizes them.",
      model: "openai:gpt-4o-mini",
      tools: miro
    },
    "Summarize the notes on board uXjVN1= and add the summary to the board.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "miro_create_sticky_note"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a new note is easy to remove" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
