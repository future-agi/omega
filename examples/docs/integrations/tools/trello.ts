// Trello: an agent that finds the card for a topic and comments on it. Reads run freely; every write
// waits for approveTool, which here approves comments and refuses everything else.
import { createTrelloTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const apiKey = env.TRELLO_API_KEY;
  const token = env.TRELLO_TOKEN;
  if (!apiKey || !token) throw new Error("Set TRELLO_API_KEY and TRELLO_TOKEN to a Trello API key and a user token.");
  const trello = createTrelloTools({ apiKey, token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Planner",
      instructions: "Find the card for the topic the user names, then add the comment they ask for. Change nothing else.",
      model: "openai:gpt-4o-mini",
      tools: trello
    },
    "Find the card about the launch checklist and comment that the copy is approved.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "trello_add_comment"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "comments are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
