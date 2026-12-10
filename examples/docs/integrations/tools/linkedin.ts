// LinkedIn: an agent that drafts a short post about a product launch and publishes it as the signed-in member.
// Reads run freely; the post is public, so it waits for approveTool, which here approves a post as the member
// and refuses every other write.
import { createLinkedInTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const accessToken = env.LINKEDIN_ACCESS_TOKEN;
  if (!accessToken) throw new Error("Set LINKEDIN_ACCESS_TOKEN to a LinkedIn access token with the openid, profile and w_member_social scopes.");
  const linkedin = createLinkedInTools({ accessToken, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Social",
      instructions: "Write the post in two sentences at most. Publish it as the member only when the user asks you to.",
      model: "openai:gpt-4o-mini",
      tools: linkedin
    },
    "Post about today's launch of Omega Studio 2.0 as me: faster runs, clearer traces and approvals built in.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "linkedin_create_post" && request.arguments.author === "me"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "posts as the member are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${String(result.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
