/**
 * SocietyTreePanel (Phase E / L4) — the flagship live agent-tree view. PURE CONSUMER: its only inputs are a
 * `SocietyTree` (folded from the `SocietyEvent` stream) + the theme. It imports NOTHING from `@omega/core` /
 * the engine — that zero-import boundary is the UI⇄agent separation, provable by a test that renders it from
 * a recorded event log with no engine present.
 */
import { Box, Text } from "ink";
import type { ReactElement } from "react";
import type { WithTheme } from "../types.js";
import type { SocietyStatus, SocietyTree, SocietyTreeAgent, SocietyTreeNode } from "../../../society/contract.js";

const NODE_GLYPH = "◆";
const AGENT_GLYPH = "●";

function statusGlyph(status: SocietyStatus): string {
  return status === "ok" ? "✓" : status === "failed" ? "✗" : "⟳";
}

function statusColor(theme: WithTheme["theme"], status: SocietyStatus): string {
  return status === "ok" ? theme.success : status === "failed" ? theme.danger : theme.accent;
}

function AgentRow({ theme, agent, indent }: WithTheme & { readonly agent: SocietyTreeAgent; readonly indent: string }) {
  const activity = agent.activity !== undefined && agent.activity.length > 0 ? agent.activity : undefined;
  return (
    <Box>
      <Text color={theme.dim}>{`${indent}  `}</Text>
      <Text color={statusColor(theme, agent.status)}>{`${statusGlyph(agent.status)} ${AGENT_GLYPH} `}</Text>
      <Text color={theme.text}>{agent.label}</Text>
      {activity !== undefined ? <Text color={theme.muted} wrap="truncate-end">{`  ${activity}`}</Text> : null}
      {agent.toolCount > 0 ? <Text color={theme.dim}>{`  ⎿ ${agent.toolCount}`}</Text> : null}
    </Box>
  );
}

function NodeRow({ theme, node, indent }: WithTheme & { readonly node: SocietyTreeNode; readonly indent: string }) {
  return (
    <Box>
      <Text color={statusColor(theme, node.status)}>{`${indent}${statusGlyph(node.status)} ${NODE_GLYPH} `}</Text>
      <Text color={theme.brand} bold>{node.title}</Text>
      {node.agents.length > 0 ? <Text color={theme.dim}>{`  (${node.agents.length} agent${node.agents.length === 1 ? "" : "s"})`}</Text> : null}
    </Box>
  );
}

/** The tree's lines from the top: each node, its agents, then its child nodes. */
function treeRows(theme: WithTheme["theme"], tree: SocietyTree, nodeId: string, depth: number): ReactElement[] {
  const node = tree.nodes.get(nodeId);
  if (node === undefined) return [];
  const indent = "  ".repeat(depth);
  return [
    <NodeRow key={`node:${nodeId}`} theme={theme} node={node} indent={indent} />,
    ...node.agents.map((agent) => <AgentRow key={`agent:${nodeId}:${agent.id}`} theme={theme} agent={agent} indent={indent} />),
    ...node.childIds.flatMap((childId) => treeRows(theme, tree, childId, depth + 1)),
  ];
}

export interface SocietyTreePanelProps extends WithTheme {
  readonly tree: SocietyTree;
  /** The most lines the tree takes (default: no limit); past it, one line says how many more there are. */
  readonly maxRows?: number;
}

/**
 * Render the society as a live tree. Returns null when there's no decomposition (graceful degance — a trivial
 * single-agent turn shows no tree). A header line summarizes the org: agents · tools.
 */
export function SocietyTreePanel({ theme, tree, maxRows = Number.POSITIVE_INFINITY }: SocietyTreePanelProps) {
  if (tree.rootId === undefined || tree.nodes.size === 0) {
    return null;
  }
  const rows = treeRows(theme, tree, tree.rootId, 0);
  const shown = rows.length <= maxRows ? rows : rows.slice(0, Math.max(1, Math.floor(maxRows) - 1));
  return (
    // S3/S29: `⧉ society` (not `▌ society` — the `▌` gutter is reserved for speakers),
    // and a top margin so it separates from the `◇ plan` above it.
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color={theme.highlight} bold>{"⧉ agents"}</Text>
        <Text color={theme.dim}>{`  ${tree.totalAgents} agent${tree.totalAgents === 1 ? "" : "s"} · ${tree.totalTools} tool${tree.totalTools === 1 ? "" : "s"}`}</Text>
      </Box>
      {shown}
      {shown.length < rows.length ? <Text color={theme.dim}>{`  … ${rows.length - shown.length} more · ⌃A shows all`}</Text> : null}
    </Box>
  );
}
