// Box: an agent that finds a document, reads it as text and comments on it. Reads run freely; the
// comment waits for approveTool, which here approves comments and refuses every other write.
import { createBoxTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.BOX_ACCESS_TOKEN;
  if (!token) throw new Error("Set BOX_ACCESS_TOKEN to a Box access token for a test enterprise or a developer token.");
  const box = createBoxTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Files",
      instructions: "Find the document the user names, read it, then leave a comment that summarises it in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: box
    },
    "Find the Q3 plan, read it and comment with its one-line summary.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "box_add_comment"; // (2)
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
