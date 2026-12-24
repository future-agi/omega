import type { AgentSpec, ToolDefinition, ToolRegistry } from "@omega/core";
import { ownField } from "./own-fields.js";

/**
 * A tool of an MCP server, marked so that its calls run one after another, also when its server is trusted and says it
 * only reads. Such a tool can keep a place between calls (the next page of a list), and nothing it declares says so:
 * calls that overlap would all read the same page.
 */
export function runsInTurn(tool: ToolDefinition): ToolDefinition {
  const annotations = ownField(tool, "annotations");
  return {
    ...tool,
    annotations: {
      ...annotations,
      metadata: { ...annotations?.metadata, executionOrder: "in-turn" },
    },
  };
}

/**
 * Marks the tools a project declares (`omega.capabilities.json`) the same way, so that a run keeps their calls in the
 * order the model asked for them. A tool that names its own order keeps it, and a spec with its own `toolConcurrency`
 * decides for all of them.
 */
export function keepProjectToolsInTurn(tools: ToolRegistry, agent: AgentSpec): void {
  if (agent.toolConcurrency !== undefined) return;
  const declared = tools
    .list()
    .filter((tool) => ownField(tool, "annotations")?.metadata?.projectCapabilityStub === true);
  for (const tool of declared) {
    tools.unregister(tool.name); // each is registered again, so they stay in their order
    tools.register(
      ownField(tool, "annotations")?.metadata?.executionOrder === undefined
        ? runsInTurn(tool)
        : tool,
    );
  }
}
