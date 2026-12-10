// Figma: an agent that reads a design file and leaves review feedback on a frame. The read runs freely; the comment waits
// for approveTool, which here approves a short comment pinned to a node and refuses every other write.
import { createFigmaTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { FIGMA_TOKEN: token, FIGMA_FILE_KEY: fileKey } = env;
  if (!token || !fileKey) throw new Error("Set FIGMA_TOKEN and FIGMA_FILE_KEY.");
  const figma = createFigmaTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Design review",
      instructions: "Read the file before you comment. Pin each comment to the frame it is about, and keep it short.",
      model: "openai:gpt-4o-mini",
      tools: figma
    },
    `Review the sign-up frame in file ${fileKey} and leave one comment about the button label.`,
    {
      approveTool: (request) => {
        const message = request.arguments.message;
        const approved = request.toolName === "figma_post_comment" && typeof request.arguments.nodeId === "string"
          && typeof message === "string" && message.length <= 280; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a short pinned comment" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
