/**
 * Where a call's tool comes from, as Omega's approval gates classify it, and how a gate's message names
 * that source.
 *
 * The rule lives in `@omega/core` (`packages/core/src/tool-source.ts`): `approvalToolSource`, `toolHintsCount`,
 * `toolScopeHintsCount` and `countsAsReadOnlyTool`. `@omega/agent-harness` reads it there too, so the CLI and the harness
 * share one copy; this module re-exports it for the CLI's gates and read-only tool sets.
 *
 * Headless read-only MCP admission and disclosure policies live in `@omega/core/society-coordination`
 * (`packages/core/src/society-coordination/read-only-mcp-admission.ts`) and are re-exported here for
 * full backward compatibility.
 *
 * A tool's own hints (`readOnly: true`, a `risk` below `high`) count at a gate only when its source is `built-in`
 * (Omega's own tool, by identity), `local` (a tool defined in code, such as an embedder's own tool) or `openapi` (an
 * OpenAPI import). For any other source (an MCP import, a frontend, A2A or remote tool, or a tool with no provenance:
 * every forged, team-written and composite tool), a gate treats the call as one that may change anything: plan mode
 * refuses it, `omega web` and a reduced directory's unattended surfaces refuse it, and the chat gate's default and
 * auto-edit modes ask about it as a high-risk call (full-access approves it, asking only about an `rm` in a confined
 * shell).
 */
import {
  countsAsReadOnlyTool,
  toolHintsCount,
  type ApprovalToolSource,
  type ToolApprovalRequest,
} from "@omega/core";

export {
  approvalToolSource,
  countsAsReadOnlyTool,
  toolHintsCount,
  toolScopeHintsCount,
  type ApprovalToolSource,
} from "@omega/core";

export {
  isMutatingMcpName,
  isVerifiedReadOnlyMcpTool,
  MUTATING_MCP_VERBS,
  readOnlyMcpDisclosure,
  tokenizeMcpToolName,
  type IsVerifiedReadOnlyMcpToolOptions,
  type ReadOnlyMcpToolCandidate,
} from "@omega/core/society-coordination";

/**
 * The call's tool declares `readOnly: true` and its source is one whose hints count. The source comes first, so a call
 * with no annotations of its own is read no further; its `readOnly` is then read as core's read-only tool sets read it
 * ({@link countsAsReadOnlyTool}), as an own field, so one that only `Object.prototype` holds is none.
 * A trusted server's MCP tool, which a read-only tool set takes, has no source whose hints count here.
 */
export function vouchedReadOnly(
  request: Pick<ToolApprovalRequest, "toolName" | "annotations">,
): boolean {
  return (
    toolHintsCount(request) &&
    countsAsReadOnlyTool({ name: request.toolName, annotations: request.annotations })
  );
}

/** How a gate's message names a source: "an MCP tool", "a tool defined in code", and so on. */
export function approvalToolSourceLabel(source: ApprovalToolSource): string {
  switch (source) {
    case "built-in":
      return "one of Omega's own tools";
    case "local":
      return "a tool defined in code";
    case "openapi":
      return "an OpenAPI operation";
    case "mcp":
      return "an MCP tool";
    case "frontend":
      return "a frontend tool";
    case "a2a":
      return "an A2A agent's tool";
    case "remote":
      return "a remote tool";
    case "no-provenance":
      return "a tool with no known source";
  }
}
