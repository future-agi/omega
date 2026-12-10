// Greenhouse: an agent that finds an application's current stage, picks the next stage, adds a note and moves the
// application. Reads run freely; each write waits for approveTool, which here approves the note and the move.
import { createGreenhouseTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.GREENHOUSE_ACCESS_TOKEN;
  if (!token) throw new Error("Set GREENHOUSE_ACCESS_TOKEN to a Greenhouse Harvest v3 access token with the scopes you need.");
  const greenhouse = createGreenhouseTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Recruiting",
      instructions: "Read the application and the job's stages before you move it. Add a note, then move it, only when the user asks.",
      model: "openai:gpt-4o-mini",
      tools: greenhouse
    },
    "Job 4012345007 has an application in process. Add a note that the phone screen went well, then move it to the next stage.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "greenhouse_add_note" || request.toolName === "greenhouse_move_application"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "notes and stage moves are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${String(result.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
