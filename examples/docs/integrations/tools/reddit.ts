// Reddit: an agent that reads a post in a subreddit and replies to it. The read runs freely; the reply waits for
// approveTool, which here approves a short comment and refuses every other write.
import { createRedditTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { REDDIT_ACCESS_TOKEN: token, REDDIT_USER_AGENT: userAgent } = env;
  if (!token || !userAgent) throw new Error("Set REDDIT_ACCESS_TOKEN and REDDIT_USER_AGENT.");
  const reddit = createRedditTools({ token, userAgent, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Community",
      instructions: "Read the post before you reply. Keep replies short and polite.",
      model: "openai:gpt-4o-mini",
      tools: reddit
    },
    "Read post abc123 in r/typescript and thank the author in a short comment.",
    {
      approveTool: (request) => {
        const text = request.arguments.text;
        const approved = request.toolName === "reddit_comment" && typeof text === "string" && text.length <= 280; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "a short comment" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
