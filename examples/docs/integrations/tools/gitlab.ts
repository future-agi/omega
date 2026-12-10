// GitLab: an agent that lists the open issues with a label and comments on one. Reads run freely; every
// write waits for approveTool, which here approves comments and refuses everything else.
import { createGitLabTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.GITLAB_TOKEN;
  if (!token) throw new Error("Set GITLAB_TOKEN to a project access token with the api scope.");
  const gitlab = createGitLabTools({ token, allowDelete: false }); // (1)

  const result = await runAgent(
    {
      name: "Triage",
      instructions: "List the open issues with the label you are given, then comment on the oldest one.",
      model: "openai:gpt-4o-mini",
      tools: gitlab
    },
    "In acme/app, find the open issues labeled bug and ask the reporter of the oldest one for a reproduction.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "gitlab_comment_issue"; // (2)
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
