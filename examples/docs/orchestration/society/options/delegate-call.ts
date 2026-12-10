// Calls a delegate_to_society tool the way one tool call of a lead agent does, outside an agent
// run, and types the fields of the result the option examples read. Cookbook 48 runs the tool
// inside an agent loop instead.
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "@omega/core";

export interface DelegationResult {
  ok: boolean;
  executionSucceeded?: boolean;
  message?: string;
  control?: string;
  admission?: {
    decision: string;
    reason: string;
    parallel: boolean;
    concurrency: number;
    serializedForSharedWorkspace?: boolean;
    executedChildIds?: string[];
  };
  completedMemberResults?: { memberId: string; subtaskId: string; status: string }[];
  mergedArtifact?: string;
  answerConstraint?: string;
  planSubstituted?: boolean;
  totalNodes?: number;
  subSocietyCount?: number;
  terminationReason?: string;
  runId?: string;
  events?: { kind: string; nodeId: string }[];
  sharedMemory?: { status: string };
  mesh?: { stats: { delivered: number; blocked: number; crossNode: number } };
  resultMeta?: { eventCount: number };
}

/** One tool call: `tool.execute(input)`, with no run context (the society tool reads none). */
export async function callTool(tool: ToolDefinition, input: JsonObject): Promise<DelegationResult> {
  return (await tool.execute(input, {} as ToolExecutionContext)) as unknown as DelegationResult;
}

/** The lanes a delegation ran, as `subtask:member`. */
export function lanes(result: DelegationResult): string[] {
  const members = result.completedMemberResults ?? [];
  return members.map((member) => `${member.subtaskId}:${member.memberId}`);
}
