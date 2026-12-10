// Smartsheet: an agent that finds the "Launch tracker" sheet, adds one row with Status "Blocked" and comments
// on that row. Reads run freely; every write and the delete tool wait for approveTool, which here approves one
// new row and a comment and refuses everything else.
import { createSmartsheetTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.SMARTSHEET_TOKEN;
  if (!token) throw new Error("Set SMARTSHEET_TOKEN to a Smartsheet API token or OAuth access token.");
  const smartsheet = createSmartsheetTools({ token, region: "com" }); // (1)

  const result = await runAgent(
    {
      name: "Tracker",
      instructions: "Find the sheet, read its columns, add the row the user asks for, then comment on it.",
      model: "openai:gpt-4o-mini",
      tools: smartsheet
    },
    'On the "Launch tracker" sheet add a row with Status "Blocked", and comment that legal review is pending.',
    {
      approveTool: (request) => {
        const rows = request.arguments.rows;
        const approved = (request.toolName === "smartsheet_add_rows" && Array.isArray(rows) && rows.length === 1)
          || request.toolName === "smartsheet_add_comment"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "one row or one comment" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
