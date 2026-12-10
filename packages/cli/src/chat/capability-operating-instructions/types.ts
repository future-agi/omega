import type { ToolDefinition } from "@omega/core";

export type AvailableToolNames = ReadonlySet<string>;

export interface CapabilityInstructionInput {
  readonly names: AvailableToolNames;
}

export type CapabilityInstructionBuilder = (
  input: CapabilityInstructionInput,
) => readonly string[];

export function toolNames(tools: readonly ToolDefinition[]): AvailableToolNames {
  return new Set(tools.map((tool) => tool.name));
}
