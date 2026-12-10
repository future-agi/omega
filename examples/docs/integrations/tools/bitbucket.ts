// Bitbucket: an agent that lists the open pull requests of a repository and comments on one. Reads run
// freely; every write waits for approveTool, which here approves comments and refuses everything else.
import { createBitbucketTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.BITBUCKET_TOKEN;
  if (!token) throw new Error("Set BITBUCKET_TOKEN to a Bitbucket access token with least privilege.");
  const bitbucket = createBitbucketTools({ token }); // (1)

  const result = await runAgent(
    {
      name: "Reviewer",
      instructions: "List the open pull requests before you comment. Comment only on the pull request the user names.",
      model: "openai:gpt-4o-mini",
      tools: bitbucket
    },
    "Say we are reviewing the first open pull request of acme/widgets today.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "bitbucket_comment_pull_request"; // (2)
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
