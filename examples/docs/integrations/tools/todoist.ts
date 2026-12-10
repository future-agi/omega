// Todoist: an agent that lists today's tasks and completes one. Reads run freely; every write waits for
// approveTool, which here approves completing a task and refuses everything else, the delete included.
import { createTodoistTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.TODOIST_API_TOKEN;
  if (!token) throw new Error("Set TODOIST_API_TOKEN to a Todoist API token.");
  const todoist = createTodoistTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Planner",
      instructions: "List today's tasks with the filter \"today\". Complete only the task the user names.",
      model: "openai:gpt-4o-mini",
      tools: todoist
    },
    "Mark \"Pay rent\" as done.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "todoist_complete_task"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "completing a task is reversible in Todoist" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
