// Asana: an agent that reads a task and, after approval, marks it complete. Reads run freely; every
// write waits for approveTool, which here approves completing a task and refuses every other change.
import { runAgent } from "@omega/core";
import { createAsanaTools } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.ASANA_TOKEN;
  if (!token) throw new Error("Set ASANA_TOKEN to an Asana personal access token.");
  const asana = createAsanaTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Planner",
      instructions: "Read the task before you change it. Change only what the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: asana
    },
    "Task 1200000000000001 is done. Mark it complete.",
    {
      approveTool: (request) => {
        const keys = Object.keys(request.arguments).sort().join(",");
        const approved = request.toolName === "asana_update_task"
          && request.arguments.completed === true && keys === "completed,taskGid"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "completing a task is allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
