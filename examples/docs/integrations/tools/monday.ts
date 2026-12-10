// monday.com: an agent that reads an item and, after approval, posts an update on it. Reads run freely;
// every write waits for approveTool, which here approves a short update and refuses every other change.
import { createMondayTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.MONDAY_TOKEN;
  if (!token) throw new Error("Set MONDAY_TOKEN to a monday.com API token.");
  const monday = createMondayTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Planner",
      instructions: "Read the item before you change it. Change only what the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: monday
    },
    "Item 1234567890 is shipped. Post an update saying so.",
    {
      approveTool: (request) => {
        const keys = Object.keys(request.arguments).sort().join(",");
        const body = request.arguments.body;
        const approved = request.toolName === "monday_create_update"
          && typeof body === "string" && body.length <= 280 && keys === "body,itemId"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a short update is allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
