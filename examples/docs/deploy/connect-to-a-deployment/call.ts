// Call a deployed agent from code: connect with the URL and the token file `omega deploy` printed,
// run the agent, then give it to another agent as a tool.
import { readFileSync } from "node:fs";
import { agent, asTool, connect, runAgent, type RemoteAgentClient } from "@omega/sdk";

// Step 1: connect with the deployment's URL and the contents of its token file.
export function connectTo(file: string): RemoteAgentClient {
  const deployment = JSON.parse(readFileSync(file, "utf8")) as { url: string; tokenFile: string };
  const token = readFileSync(deployment.tokenFile, "utf8").trim();
  return connect(deployment.url, { token });
}

// Step 2: run the deployed agent and wait for its answer.
export async function ask(support: RemoteAgentClient, question: string) {
  const run = await support.runs.wait({ entry: "support", input: question });
  console.log(run.status, JSON.stringify(run.output));
  return run;
}

// Step 3: give it to another agent as a tool.
export function triage(support: RemoteAgentClient) {
  const supportTool = asTool(support, {
    name: "support_agent",
    description: "Answers questions about orders.",
    entry: "support"
  });
  return agent({
    name: "Triage",
    instructions: "Ask support_agent about any order, then pass its answer on.",
    model: "openai:gpt-4o-mini",
    tools: [supportTool]
  });
}

// Step 4: run both.
export async function main(file = process.argv[2] ?? "support-bot.json") {
  const support = connectTo(file);
  const run = await ask(support, "Where is order 7?");
  const result = await runAgent(triage(support), "Where is order 7?");
  console.log(result.content);
  return { run, result };
}

if (process.argv[1] === import.meta.filename) await main();
