import type { CapabilityInstructionInput } from "./types.js";
import { statusNextActionsClaimBlocker } from "./status-next-actions.js";

export function toolingCapabilityInstructions(input: CapabilityInstructionInput): readonly string[] {
  const { names } = input;
  if (!names.has("tooling_status")) {
    return [];
  }
  return [
    "Use `tooling_status` before claiming tools, MCP, apps, plugins, or skills are wired; it is read-only " +
    "and reports the current model-callable tool inventory, MCP bridge/server posture, resource/prompt gates, " +
    "tool-search availability, browser-driver readiness, connector catalog posture, and capability-growth surfaces without probing MCP servers.",
    statusNextActionsClaimBlocker({
      toolName: "tooling_status",
      claimScope: "tools/MCP/apps/plugins/skills work",
      examples: `${names.has("tool_search") ? "tool_search, " : ""}MCP bridge, browser-driver, or connector evidence is missing, or write/action tools require safety_status before use`,
    }),
    `Use ${names.has("tool_search") ? "`tool_search` for choosing a specific callable tool, but use " : ""}\`tooling_status\` for integration posture ` +
    "and safety boundaries such as no default MCP probes, no secret reads, and human-reviewed resources/prompts.",
  ];
}
