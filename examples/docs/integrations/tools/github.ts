// Connect an agent to GitHub: the read tools run on their own, and every write waits for approval.
import { agent, createGitHubTools, runAgent, type ToolApprovalHandler } from "@omega/core";

export async function main(baseUrl = process.env.GITHUB_API_URL ?? "https://api.github.com") {
  // Step 1: create the GitHub tools.
  const github = createGitHubTools({
    token: process.env.GITHUB_TOKEN, // (1)
    baseUrl // (2)
  });

  // Step 2: give them to an agent.
  const triage = agent({
    name: "Triage",
    instructions: "Triage GitHub issues. Ask the reporter for what is missing.",
    model: "openai:gpt-4o-mini",
    tools: github
  });

  // Step 3: decide which writes may run.
  const approveTool: ToolApprovalHandler = (request) => {
    const approved = request.toolName === "github_comment"; // (3)
    console.log(`${request.toolName}: ${approved ? "approved" : "refused"}`);
    return { approved, reason: approved ? "Comments are allowed." : "Only comments are allowed." };
  };

  // Step 4: run the agent with the approval handler.
  const result = await runAgent(triage, "Ask for steps to reproduce on the newest open bug in acme/app.", {
    approveTool
  });
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
