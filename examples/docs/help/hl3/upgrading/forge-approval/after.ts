import { agent, createFullAccessAgentToolkit, createOmega, type ModelProvider } from "@omega/core";
import type { ToolApprovalRequest } from "@omega/core";
import { builderModel } from "./builder-model.ts";

export async function main(
  model: ModelProvider = builderModel(),
  review = async (_request: ToolApprovalRequest) => false
) {
  const toolkit = createFullAccessAgentToolkit({ fullAccess: false });
  const builder = agent({
    id: "builder",
    name: "Builder",
    instructions: "When no tool fits the task, forge one.",
    model: model.id
  });
  const app = createOmega({
    providers: [model],
    tools: toolkit.tools,
    approveTool: async (request) => ({
      approved: await review(request), // show request.arguments.code to a person
      reviewerId: "tools-review"
    }),
    agents: [builder]
  });

  const result = await app.run("builder", "Add a tool that turns a title into a URL slug.");
  const slugify = toolkit.registry.get("slugify"); // the forged tool, if one was added
  return { app, answer: result.content, calls: result.toolResults, slugify };
}

if (process.argv[1] === import.meta.filename) console.log((await main()).answer);
