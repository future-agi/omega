import { agent, createFullAccessAgentToolkit, createOmega, type ModelProvider } from "@omega/core";
import type { ToolApprovalRequest } from "@omega/core";
import { builderModel } from "../forge-approval/builder-model.ts";
import { teamStore } from "./team-store.ts";

export async function main(
  model: ModelProvider = builderModel(),
  review = async (_request: ToolApprovalRequest) => false
) {
  const toolkit = createFullAccessAgentToolkit({ fullAccess: false, forgedToolStore: teamStore() });
  const writer = agent({ id: "writer", name: "Writer", instructions: "Use the team's tools.", model: model.id });
  const app = createOmega({
    providers: [model],
    tools: toolkit.tools,
    approveTool: async (request) => ({
      approved: request.toolName === "forge_tool" || request.annotations?.metadata?.forged === true
        ? await review(request) // a forged tool's call is reviewed like forging it
        : false,
      reviewerId: "tools-review"
    }),
    agents: [writer]
  });

  const result = await app.run("writer", "Slugify Release Notes 2026");
  return { answer: result.content, calls: result.toolResults };
}

if (process.argv[1] === import.meta.filename) console.log((await main()).answer);
