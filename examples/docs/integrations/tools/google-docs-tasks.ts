// Google Docs and Google Tasks: an agent that reads a meeting document and adds a follow-up task. The read
// runs freely; the task waits for approveTool, which here approves creating one task and refuses every other write.
import { createGoogleDocsTools, createGoogleTasksTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.GOOGLE_ACCESS_TOKEN;
  if (!token) throw new Error("Set GOOGLE_ACCESS_TOKEN to an OAuth access token with the documents.readonly and tasks scopes.");
  const tools = [
    ...createGoogleDocsTools({ token, readOnly: true }), // (1)
    ...createGoogleTasksTools({ token })
  ];

  const result = await runAgent(
    {
      name: "Notes",
      instructions: "Read the document, then add one task for its most urgent action item.",
      model: "openai:gpt-4o-mini",
      tools
    },
    "Read document 1AbCdEfGhIjKl and add a task to my default list for the next step.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "gtasks_create_task"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a new task" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
