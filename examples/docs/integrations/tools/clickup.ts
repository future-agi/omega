// ClickUp: an agent that reads a task and, after approval, marks it complete. Reads run freely; every
// write waits for approveTool, which here approves a status change and refuses every other change.
import { createClickUpTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.CLICKUP_TOKEN;
  if (!token) throw new Error("Set CLICKUP_TOKEN to a ClickUp personal API token.");
  const clickup = createClickUpTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Planner",
      instructions: "Read the task before you change it. Change only what the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: clickup
    },
    "Task 86abc12de is done. Set its status to complete.",
    {
      approveTool: (request) => {
        const keys = Object.keys(request.arguments).sort().join(",");
        const approved = request.toolName === "clickup_update_task"
          && request.arguments.status === "complete" && keys === "status,taskId"; // (2)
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
