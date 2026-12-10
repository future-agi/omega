// Webflow: an agent that drafts a CMS item and then publishes it. Reads run freely; every write waits
// for approveTool, which here approves writes to one collection only and refuses everything else.
import { createWebflowTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.WEBFLOW_API_TOKEN;
  if (!token) throw new Error("Set WEBFLOW_API_TOKEN to a Webflow API token with CMS access.");
  const collectionId = "6501a0c4e1";
  const webflow = createWebflowTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Editor",
      instructions: "Create the post as a draft first. Publish it only when the user asks.",
      model: "openai:gpt-4o-mini",
      tools: webflow
    },
    "Draft a post titled Release notes, then publish it.",
    {
      approveTool: (request) => {
        const approved = request.arguments.collectionId === collectionId; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "the blog collection" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
