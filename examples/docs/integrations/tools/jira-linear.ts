import { createJiraTools, createLinearTools, runAgent, type ToolApprovalHandler } from "@omega/core";

/** Jira tools for one site, signed in with an Atlassian account email and API token. */
export function jiraTools(siteUrl = "https://your-team.atlassian.net") {
  return createJiraTools({
    siteUrl, // (1)
    email: process.env.JIRA_EMAIL ?? "you@example.com",
    getToken: () => process.env.JIRA_API_TOKEN ?? "", // (2)
  });
}

/** Linear tools, signed in with a personal API key. */
export function linearTools(endpoint = "https://api.linear.app/graphql") {
  return createLinearTools({ endpoint, getToken: () => process.env.LINEAR_API_KEY ?? "" });
}

/** Answer a question from Jira with the read tools; nothing here needs approval. */
export async function main(siteUrl?: string) {
  const result = await runAgent({
    name: "Triage",
    instructions: "Answer from Jira. Search with jira_search_issues, then read with jira_get_issue.",
    model: "openai:gpt-4o-mini",
    tools: jiraTools(siteUrl),
  }, "What is the newest open bug in the OPS project?");
  console.log(result.content);
  return result;
}

/** File a Linear follow-up; the approval handler decides before anything is created. */
export async function fileFollowUp(approveTool: ToolApprovalHandler, endpoint?: string) {
  return runAgent({
    name: "Planner",
    instructions: "Create Linear issues with linear_create_issue in team ENG (id team-eng).",
    model: "openai:gpt-4o-mini",
    tools: linearTools(endpoint),
  }, "File a follow-up to rotate the build host's logs.", { approveTool }); // (3)
}

if (process.argv[1] === import.meta.filename) await main();
