// The "Smallest working example" of the Approvals page: a tool that always asks, and a handler that
// decides each call before its body runs.
import { runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const deploy = tool({
  name: "deploy",
  description: "Deploy a version of the web app to an environment.",
  inputSchema: { version: "string", environment: { type: "string", enum: ["staging", "prod"] } },
  annotations: {
    risk: "high",
    approval: { mode: "always", reason: "Deploys change what customers run." } // (1)
  },
  execute: ({ version, environment }: { version: string; environment: string }) => ({
    version,
    environment,
    deployed: true
  })
});

export const changePolicy: ToolApprovalHandler = (request) => { // (2)
  if (request.arguments.environment === "prod") {
    return {
      approved: false,
      reason: "Prod is frozen until Thursday.",
      reviewerId: "change-policy"
    };
  }
  return { approved: true, reviewerId: "change-policy" };
};

export async function main() {
  const result = await runAgent(
    {
      name: "Release bot",
      instructions: "Deploy what you are asked to, then report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [deploy]
    },
    "Deploy 2.4.0 to staging and to prod.",
    { approveTool: changePolicy } // (3)
  );
  for (const call of result.toolResults) {
    console.log(`${call.name} ${JSON.stringify(call.content)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
