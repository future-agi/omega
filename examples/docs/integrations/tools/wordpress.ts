// WordPress: an agent that drafts a post and publishes it. Reads run freely; every write waits for
// approveTool, which here approves creating a draft and publishing it and refuses everything else.
import { createWordPressTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const { WORDPRESS_SITE_URL: siteUrl, WORDPRESS_USERNAME: username, WORDPRESS_APP_PASSWORD: applicationPassword } = env;
  if (!siteUrl || !username || !applicationPassword) {
    throw new Error("Set WORDPRESS_SITE_URL, WORDPRESS_USERNAME and WORDPRESS_APP_PASSWORD.");
  }
  const wordpress = createWordPressTools({ siteUrl, username, applicationPassword, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Editor",
      instructions: "Create the post as a draft, then publish it once the user has asked for that.",
      model: "openai:gpt-4o-mini",
      tools: wordpress
    },
    "Write a short post titled \"Hello\" and publish it.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "wordpress_create_post" || request.toolName === "wordpress_publish_post"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "the user asked for this post" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
