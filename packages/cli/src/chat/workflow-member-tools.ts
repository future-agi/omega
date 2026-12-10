import type { ChatWorkflowMemberToolEvidence } from "./workflow-turn-receipt.js";

export interface ChatWorkflowMemberToolSummary {
  readonly key: string;
  readonly family: ChatWorkflowMemberToolEvidence["family"];
  readonly toolName: string;
  readonly count: number;
  readonly failed: number;
}

export interface ChatWorkflowMemberToolFamilySummary {
  readonly family: ChatWorkflowMemberToolEvidence["family"];
  readonly summary: readonly ChatWorkflowMemberToolSummary[];
}

export function summarizeWorkflowMemberTools(
  memberTools: readonly ChatWorkflowMemberToolEvidence[] | undefined,
): readonly ChatWorkflowMemberToolSummary[] {
  if (memberTools === undefined || memberTools.length === 0) {
    return [];
  }
  const counts = new Map<string, ChatWorkflowMemberToolSummary>();
  for (const memberTool of memberTools) {
    const key = `${memberTool.family}:${memberTool.toolName}`;
    const existing = counts.get(key);
    if (existing === undefined) {
      counts.set(key, {
        key,
        family: memberTool.family,
        toolName: memberTool.toolName,
        count: 1,
        failed: memberTool.ok ? 0 : 1,
      });
      continue;
    }
    counts.set(key, {
      ...existing,
      count: existing.count + 1,
      failed: existing.failed + (memberTool.ok ? 0 : 1),
    });
  }
  return [...counts.values()];
}

export function summarizeWorkflowMemberToolsByFamily(
  memberTools: readonly ChatWorkflowMemberToolEvidence[] | undefined,
): readonly ChatWorkflowMemberToolFamilySummary[] {
  const summary = summarizeWorkflowMemberTools(memberTools);
  if (summary.length === 0) {
    return [];
  }
  return (["elastic", "society"] as const)
    .map((family) => ({
      family,
      summary: summary.filter((item) => item.family === family),
    }))
    .filter((item) => item.summary.length > 0);
}

export function formatWorkflowMemberToolSummary(
  summary: readonly ChatWorkflowMemberToolSummary[],
  separator = "; ",
): string {
  return summary
    .map((item) => {
      const status = item.failed > 0 ? `${item.failed} failed` : "ok";
      return `${item.key} x${item.count} ${status}`;
    })
    .join(separator);
}

export function formatWorkflowMemberToolFamilySummary(
  summary: readonly ChatWorkflowMemberToolSummary[],
  separator = " · ",
): string {
  return summary
    .map((item) => {
      const status = item.failed > 0 ? `${item.failed} failed` : "ok";
      return `${item.toolName} x${item.count} ${status}`;
    })
    .join(separator);
}

export function workflowMemberToolSummaryHasFailures(
  summary: readonly ChatWorkflowMemberToolSummary[],
): boolean {
  return summary.some((item) => item.failed > 0);
}
