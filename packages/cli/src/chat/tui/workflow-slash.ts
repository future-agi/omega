import {
  parseChatWorkflowRouteOverride,
  type ChatWorkflowRouteOverride,
} from "../workflow-route-override.js";

export type TuiWorkflowSlashAction = {
  readonly kind: "workflowMode";
  readonly mode?: ChatWorkflowRouteOverride;
};

export function resolveTuiWorkflowSlash(line: string): TuiWorkflowSlashAction | undefined {
  const trimmed = line.trim();
  const parts = trimmed.split(/\s+/);
  const token = parts[0]?.toLowerCase();
  if (token !== "/workflow" && token !== "/workflow-mode" && token !== "/route" && token !== "/routing") {
    return undefined;
  }
  const mode = parseChatWorkflowRouteOverride(parts[1]);
  if (mode !== undefined) {
    return { kind: "workflowMode", mode };
  }
  return parts.length === 1 ? { kind: "workflowMode" } : undefined;
}
