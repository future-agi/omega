// Dropbox: an agent that reads a notes file and saves a summary next to it. The read runs freely; the upload waits for
// approveTool, which here approves a new file under /Notes and refuses an overwrite or any other write.
import { createDropboxTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { DROPBOX_ACCESS_TOKEN: token } = env;
  if (!token) throw new Error("Set DROPBOX_ACCESS_TOKEN.");
  const dropbox = createDropboxTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Files",
      instructions: "Read a file before you write about it. Save new files with mode add, and do not replace a file.",
      model: "openai:gpt-4o-mini",
      tools: dropbox
    },
    "Read /Notes/Meeting.md and save a three-line summary as /Notes/Meeting summary.md.",
    {
      approveTool: (request) => {
        const path = request.arguments.path;
        const approved = request.toolName === "dropbox_upload_text" && request.arguments.mode === "add"
          && typeof path === "string" && path.startsWith("/Notes/"); // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a new file under /Notes" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
