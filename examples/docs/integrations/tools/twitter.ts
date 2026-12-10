// X (Twitter): an agent that searches recent posts and publishes a reply. The search runs freely; the post
// waits for approveTool, which here approves a post of at most 200 characters and refuses every other write.
import { createXTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.X_BEARER_TOKEN;
  if (!token) throw new Error("Set X_BEARER_TOKEN to a user-context OAuth 2.0 token with tweet.read and tweet.write.");
  const x = createXTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Community",
      instructions: "Search before you post. Reply only to a post you found, in one short sentence.",
      model: "openai:gpt-4o-mini",
      tools: x
    },
    "Find a recent post that asks about Omega and reply with a link to the docs.",
    {
      approveTool: (request) => {
        const text = request.arguments.text;
        const approved = request.toolName === "x_create_post" && typeof text === "string" && text.length <= 200; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a short post" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
