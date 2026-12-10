// Edit a call before it runs: the handler approves the deploy, but to staging. The runtime checks the
// edit against the tool's schema, runs the edited call, and tells the model what ran.
import { InMemoryTraceSink, runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const deploy = tool({
  name: "deploy",
  description: "Deploy a version of the web app to an environment.",
  inputSchema: { version: "string", environment: { type: "string", enum: ["staging", "prod"] } },
  annotations: { risk: "high", approval: { mode: "always" } },
  execute: ({ version, environment }: { version: string; environment: string }) => ({
    deployed: `${version} to ${environment}`
  })
});

export const freezeProd: ToolApprovalHandler = (request) => {
  if (request.arguments.environment !== "prod") return { approved: true };
  return {
    approved: true,
    arguments: { ...request.arguments, environment: "staging" }, // (1)
    reason: "Prod is frozen until Thursday; deployed to staging instead.", // (2)
    reviewerId: "change-policy"
  };
};

export async function main(approveTool: ToolApprovalHandler = freezeProd) {
  const trace = new InMemoryTraceSink();
  const result = await runAgent(
    {
      name: "Release bot",
      instructions: "Deploy what you are asked to, then report what happened.",
      model: "openai:gpt-4o-mini",
      tools: [deploy]
    },
    "Deploy 2.4.0 to prod.",
    { approveTool, trace } // (3)
  );
  return { result, trace };
}

if (process.argv[1] === import.meta.filename) await main();
