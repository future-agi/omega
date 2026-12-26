/**
 * SwarmFabricBoardPanel — Hyperscale multi-zoom Ink board (Zoom 0 / Zoom 1 / Zoom 2).
 *
 * PURE UI CONSUMER: imports NOTHING from `@omega/core` runtime — preserving the same UI/engine
 * boundary proven by `SocietyTreePanel.tsx`. Elevates Omega's existing `SocietyTree` and
 * `SocietyBoardView` into the unified hyperscale `SwarmProjectionSnapshot` contract shared with
 * Console `/workspace/swarms/fabric/*`.
 */
import { useMemo, useState, type ReactElement } from "react";
import { Box, Text, useInput } from "ink";
import type { SocietyBoardView } from "@omega/studio-protocol";
import type { WithTheme } from "../types.js";
import type { SocietyTree } from "../../../society/contract.js";
import {
  buildVisibleOrgRows,
  formatCompactCount,
  formatMicroUsd,
  projectFromSocietyBoard,
  projectFromSocietyTree,
  type SwarmBoardBadge,
  type SwarmBoardMessage,
  type SwarmCommandRibbon,
  type SwarmFileLeaseRow,
  type SwarmNodeState,
  type SwarmOrgTreeNode,
  type SwarmProjectionSnapshot,
  type SwarmScopedBoard,
  type SwarmWorkerRow,
  type SwarmZoomLevel,
} from "../swarm-projection-client.js";

function nodeStateGlyph(state: SwarmNodeState): string {
  switch (state) {
    case "done":
      return "✓";
    case "failed":
      return "✗";
    case "paused":
      return "⏸";
    case "blocked":
    case "awaiting_approval":
      return "⚑";
    case "idle":
      return "○";
    default:
      return "⟳";
  }
}

function nodeStateColor(theme: WithTheme["theme"], state: SwarmNodeState): string {
  switch (state) {
    case "done":
      return theme.success;
    case "failed":
      return theme.danger;
    case "paused":
    case "blocked":
    case "awaiting_approval":
      return theme.warn;
    case "idle":
      return theme.dim;
    default:
      return theme.accent;
  }
}

function badgeLabel(badge: SwarmBoardBadge): string {
  switch (badge) {
    case "verified_pass":
      return "[VERIFIED PASS]";
    case "hitl":
      return "[HITL]";
    case "done":
      return "[done]";
    case "blocked":
      return "[blocked]";
    case "handover":
      return "[handover]";
    case "fork":
      return "[fork]";
    case "evolve":
      return "[evolve]";
    case "race":
      return "[race]";
  }
}

function badgeColor(theme: WithTheme["theme"], badge: SwarmBoardBadge): string {
  switch (badge) {
    case "verified_pass":
    case "done":
      return theme.success;
    case "hitl":
    case "blocked":
      return theme.warn;
    case "fork":
    case "evolve":
    case "race":
      return theme.highlight;
    default:
      return theme.accent;
  }
}

function formatComputeMixSummary(ribbon: SwarmCommandRibbon): string {
  const parts: string[] = [];
  if (ribbon.computeMix.arm64 > 0)
    parts.push(`ARM64:${formatCompactCount(ribbon.computeMix.arm64)}`);
  if (ribbon.computeMix.cloud > 0)
    parts.push(`Cloud:${formatCompactCount(ribbon.computeMix.cloud)}`);
  if (ribbon.computeMix.e2b > 0) parts.push(`E2B:${formatCompactCount(ribbon.computeMix.e2b)}`);
  if (ribbon.computeMix.shared > 0)
    parts.push(`Shared:${formatCompactCount(ribbon.computeMix.shared)}`);
  return parts.length > 0 ? parts.join(" ") : "local";
}

function formatBurnSummary(ribbon: SwarmCommandRibbon): string {
  const spend = formatMicroUsd(ribbon.spendMicroUsd);
  const cap =
    ribbon.budgetCapMicroUsd !== "0" ? `/${formatMicroUsd(ribbon.budgetCapMicroUsd)}` : "";
  return `${spend}${cap}`;
}

/** Zoom 0: 1-line hyperscale command ribbon with compute mix, exact micro-USD burn, proof %, and Merkle badge. */
export function SwarmCommandRibbonRow({
  theme,
  ribbon,
}: WithTheme & { readonly ribbon: SwarmCommandRibbon }): ReactElement {
  const merkleOk = ribbon.merkleProof.verified;
  const countLabel = `${formatCompactCount(ribbon.totalAgents)} agent${ribbon.totalAgents === 1 ? "" : "s"}`;
  const stateColor =
    ribbon.failedAgents > 0 ? theme.danger : ribbon.activeAgents > 0 ? theme.accent : theme.success;

  return (
    <Box>
      <Text color={theme.highlight} bold>
        {"⧉ swarm"}
      </Text>
      <Text color={theme.text}>{`  ${countLabel}`}</Text>
      <Text color={stateColor}>
        {`  (${formatCompactCount(ribbon.activeAgents)} active · ${formatCompactCount(ribbon.doneAgents)} done${ribbon.failedAgents > 0 ? ` · ${formatCompactCount(ribbon.failedAgents)} failed` : ""})`}
      </Text>
      <Text color={theme.muted}>{`  · ${formatComputeMixSummary(ribbon)}`}</Text>
      <Text color={theme.dim}>{`  · ${formatBurnSummary(ribbon)}`}</Text>
      <Text color={theme.success}>{`  · ${ribbon.proofPassPct.toFixed(1)}% proved`}</Text>
      <Text color={merkleOk ? theme.success : theme.warn}>
        {`  · ◆ merkle:${ribbon.merkleProof.shortRoot} ${merkleOk ? "✓" : "✗"}`}
      </Text>
    </Box>
  );
}

function OrgTreeRow({
  theme,
  node,
  selected,
}: WithTheme & { readonly node: SwarmOrgTreeNode; readonly selected: boolean }): ReactElement {
  const indent = "  ".repeat(node.depth);
  const toggleGlyph = node.childCount > 0 ? (node.expanded ? "▾" : "▸") : "·";
  const countBadge = `(${formatCompactCount(node.agentCount)})`;
  const poolBadge =
    node.computePool !== undefined || node.arch !== undefined
      ? ` [${[node.computePool, node.arch].filter((v): v is string => v !== undefined).join("/")}]`
      : "";
  const modelBadge = node.modelTier !== undefined ? ` · ${node.modelTier}` : "";

  return (
    <Box>
      <Text color={selected ? theme.accentBright : theme.dim}>{selected ? "▸ " : "  "}</Text>
      <Text color={theme.dim}>{`${indent}${toggleGlyph} `}</Text>
      <Text color={nodeStateColor(theme, node.state)}>{`${nodeStateGlyph(node.state)} `}</Text>
      <Text color={selected ? theme.accentBright : theme.text} bold={selected || node.depth === 0}>
        {node.label}
      </Text>
      <Text color={theme.muted}>{` ${countBadge}`}</Text>
      {modelBadge.length > 0 ? <Text color={theme.dim}>{modelBadge}</Text> : null}
      {poolBadge.length > 0 ? <Text color={theme.accent}>{poolBadge}</Text> : null}
      {node.spendMicroUsd !== undefined ? (
        <Text color={theme.dim}>{` · ${formatMicroUsd(node.spendMicroUsd)}`}</Text>
      ) : null}
    </Box>
  );
}

export interface SwarmOrgTreeViewProps extends WithTheme {
  readonly nodes: readonly SwarmOrgTreeNode[];
  readonly totalNodeCount: number;
  readonly expandedIds?: ReadonlySet<string>;
  readonly selectedIndex?: number;
  readonly maxRows?: number;
}

/** Zoom 1: Lazy-expanded rolled-up Org Tree (strictly O(visible) bounded by `maxRows`). */
export function SwarmOrgTreeView({
  theme,
  nodes,
  totalNodeCount,
  expandedIds,
  selectedIndex = -1,
  maxRows = 16,
}: SwarmOrgTreeViewProps): ReactElement {
  const effectiveExpanded = useMemo(
    () => expandedIds ?? new Set(nodes.filter((n) => n.expanded).map((n) => n.id)),
    [expandedIds, nodes],
  );
  const { rows, hiddenCount } = useMemo(
    () => buildVisibleOrgRows(nodes, effectiveExpanded, maxRows, totalNodeCount),
    [nodes, effectiveExpanded, maxRows, totalNodeCount],
  );

  return (
    <Box flexDirection="column" marginTop={1}>
      {rows.map((node, idx) => (
        <OrgTreeRow
          key={`org:${node.id}`}
          theme={theme}
          node={node}
          selected={idx === selectedIndex}
        />
      ))}
      {hiddenCount > 0 ? (
        <Text color={theme.dim}>
          {`  … ${formatCompactCount(hiddenCount)} more nodes · Enter expands · 0/1/2 zoom`}
        </Text>
      ) : null}
    </Box>
  );
}

function MessageRow({
  theme,
  message,
}: WithTheme & { readonly message: SwarmBoardMessage }): ReactElement {
  const hostTag =
    message.nodeHost !== undefined
      ? ` [${message.nodeHost}${message.arch !== undefined ? `/${message.arch}` : ""}]`
      : "";
  return (
    <Box>
      <Text color={theme.dim}>{`  #${message.seq} `}</Text>
      <Text color={theme.accentBright} bold>
        {message.author}
      </Text>
      {hostTag.length > 0 ? <Text color={theme.dim}>{hostTag}</Text> : null}
      {message.badges.map((badge) => (
        <Text key={`${message.seq}:${badge}`} color={badgeColor(theme, badge)}>
          {` ${badgeLabel(badge)}`}
        </Text>
      ))}
      <Text color={theme.text} wrap="truncate-end">{`  ${message.text}`}</Text>
    </Box>
  );
}

function WorkerRow({
  theme,
  worker,
}: WithTheme & { readonly worker: SwarmWorkerRow }): ReactElement {
  return (
    <Box>
      <Text
        color={nodeStateColor(theme, worker.state)}
      >{`  ${nodeStateGlyph(worker.state)} `}</Text>
      <Text color={theme.text} bold>
        {worker.label}
      </Text>
      <Text
        color={theme.accent}
      >{` [${worker.provider}/${worker.arch}@${worker.computeNode}]`}</Text>
      <Text color={theme.dim}>{` · ${worker.modelTier}`}</Text>
      {worker.currentTask !== undefined ? (
        <Text color={theme.muted} wrap="truncate-end">{` · ${worker.currentTask}`}</Text>
      ) : null}
      {worker.lastTool !== undefined ? (
        <Text color={theme.dim}>{` · ⎿ ${worker.lastTool}`}</Text>
      ) : null}
    </Box>
  );
}

function LeaseRow({
  theme,
  lease,
}: WithTheme & { readonly lease: SwarmFileLeaseRow }): ReactElement {
  const conflictColor = lease.conflictCount > 0 ? theme.danger : theme.dim;
  return (
    <Box>
      <Text color={theme.muted}>{`  ⚿ ${lease.pathPattern}`}</Text>
      <Text color={theme.dim}>{` (${lease.mode} · ${lease.holderId})`}</Text>
      {lease.conflictCount > 0 ? (
        <Text
          color={conflictColor}
        >{` · ${lease.conflictCount} conflict${lease.conflictCount === 1 ? "" : "s"}`}</Text>
      ) : null}
    </Box>
  );
}

export interface SwarmSquadBoardViewProps extends WithTheme {
  readonly board: SwarmScopedBoard;
  readonly ribbon: SwarmCommandRibbon;
  readonly maxMessages?: number;
  readonly maxWorkers?: number;
}

/** Zoom 2: Scoped `#seq` message board, active workers with compute badges, leases, and Merkle proof. */
export function SwarmSquadBoardView({
  theme,
  board,
  ribbon,
  maxMessages = 8,
  maxWorkers = 8,
}: SwarmSquadBoardViewProps): ReactElement {
  const shownMessages = board.messages.slice(-Math.max(1, maxMessages));
  const hiddenMessages = Math.max(0, board.totalMessages - shownMessages.length);
  const shownWorkers = board.workers.slice(0, Math.max(1, maxWorkers));
  const hiddenWorkers = Math.max(0, board.workers.length - shownWorkers.length);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Text color={theme.highlight} bold>{`◈ board · ${board.squadLabel}`}</Text>
        <Text color={theme.dim}>
          {`  #${board.lastSeq} · ${board.totalMessages} msg${board.totalMessages === 1 ? "" : "s"} · ${board.workers.length} worker${board.workers.length === 1 ? "" : "s"} · ${board.leases.length} lease${board.leases.length === 1 ? "" : "s"}`}
        </Text>
      </Box>

      {shownWorkers.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.muted} bold>
            {"  workers"}
          </Text>
          {shownWorkers.map((worker) => (
            <WorkerRow key={`worker:${worker.id}`} theme={theme} worker={worker} />
          ))}
          {hiddenWorkers > 0 ? (
            <Text color={theme.dim}>{`  … ${formatCompactCount(hiddenWorkers)} more workers`}</Text>
          ) : null}
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        <Text color={theme.muted} bold>
          {"  messages"}
        </Text>
        {hiddenMessages > 0 ? (
          <Text
            color={theme.dim}
          >{`  … ${formatCompactCount(hiddenMessages)} earlier messages`}</Text>
        ) : null}
        {shownMessages.length === 0 ? (
          <Text color={theme.dim}>{"  no board messages yet"}</Text>
        ) : (
          shownMessages.map((msg) => (
            <MessageRow key={`msg:${msg.seq}`} theme={theme} message={msg} />
          ))
        )}
      </Box>

      {board.leases.length > 0 ? (
        <Box flexDirection="column" marginTop={1}>
          <Text color={theme.muted} bold>
            {"  leases"}
          </Text>
          {board.leases.map((lease) => (
            <LeaseRow key={`lease:${lease.leaseId}`} theme={theme} lease={lease} />
          ))}
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text color={ribbon.merkleProof.verified ? theme.success : theme.warn}>
          {`  ◆ merkle:${ribbon.merkleProof.shortRoot} · ${ribbon.merkleProof.verifiedCount}/${ribbon.merkleProof.leafCount} leaves verified (${ribbon.merkleProof.algorithm})`}
        </Text>
      </Box>
    </Box>
  );
}

export interface SwarmFabricBoardPanelProps extends WithTheme {
  readonly projection?: SwarmProjectionSnapshot;
  /** Optional existing Omega `SocietyTree` to elevate directly into the hyperscale panel. */
  readonly societyTree?: SocietyTree;
  /** Optional existing `@omega/studio-protocol` `SocietyBoardView` to elevate directly. */
  readonly societyBoardView?: SocietyBoardView;
  readonly zoom?: SwarmZoomLevel;
  readonly expandedIds?: ReadonlySet<string>;
  readonly selectedIndex?: number;
  readonly maxRows?: number;
  readonly maxMessages?: number;
  readonly maxWorkers?: number;
}

/**
 * Unified hyperscale swarm panel (Zoom 0 ribbon, Zoom 1 lazy Org Tree, Zoom 2 scoped `#seq` board).
 * Returns `null` when there is no active swarm/decomposition (graceful degradation).
 */
export function SwarmFabricBoardPanel({
  theme,
  projection,
  societyTree,
  societyBoardView,
  zoom,
  expandedIds,
  selectedIndex = -1,
  maxRows = 16,
  maxMessages = 8,
  maxWorkers = 8,
}: SwarmFabricBoardPanelProps): ReactElement | null {
  const resolved = useMemo<SwarmProjectionSnapshot | undefined>(() => {
    if (projection !== undefined) return projection;
    if (societyTree !== undefined) return projectFromSocietyTree(societyTree);
    if (societyBoardView !== undefined) return projectFromSocietyBoard(societyBoardView);
    return undefined;
  }, [projection, societyTree, societyBoardView]);

  if (
    resolved === undefined ||
    (resolved.ribbon.totalAgents === 0 &&
      resolved.tree.nodes.length === 0 &&
      resolved.board.messages.length === 0)
  ) {
    return null;
  }

  const activeZoom: SwarmZoomLevel = zoom ?? resolved.zoom;

  return (
    <Box flexDirection="column" marginTop={1}>
      <SwarmCommandRibbonRow theme={theme} ribbon={resolved.ribbon} />
      {activeZoom === 1 ? (
        <SwarmOrgTreeView
          theme={theme}
          nodes={resolved.tree.nodes}
          totalNodeCount={resolved.tree.totalNodeCount}
          {...(expandedIds !== undefined ? { expandedIds } : {})}
          selectedIndex={selectedIndex}
          maxRows={maxRows}
        />
      ) : null}
      {activeZoom === 2 ? (
        <SwarmSquadBoardView
          theme={theme}
          board={resolved.board}
          ribbon={resolved.ribbon}
          maxMessages={maxMessages}
          maxWorkers={maxWorkers}
        />
      ) : null}
    </Box>
  );
}

export interface SwarmFabricWatchOverlayProps extends WithTheme {
  readonly projection: SwarmProjectionSnapshot;
  readonly initialZoom?: SwarmZoomLevel;
  readonly maxRows?: number;
  readonly onClose: () => void;
}

/**
 * Interactive drill-in overlay mirroring `SocietyWatchOverlay` grammar:
 * `0`/`1`/`2` switches zoom levels, `↑↓`/`jk` navigates org nodes, `Enter`/`→` toggles lazy expansion,
 * and `q`/`Esc` closes the overlay.
 */
export function SwarmFabricWatchOverlay({
  theme,
  projection,
  initialZoom,
  maxRows = 16,
  onClose,
}: SwarmFabricWatchOverlayProps): ReactElement {
  const [zoom, setZoom] = useState<SwarmZoomLevel>(initialZoom ?? projection.zoom);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(
    () => new Set(projection.tree.nodes.filter((n) => n.expanded).map((n) => n.id)),
  );

  const visible = useMemo(
    () =>
      buildVisibleOrgRows(
        projection.tree.nodes,
        expandedIds,
        maxRows,
        projection.tree.totalNodeCount,
      ),
    [projection.tree.nodes, expandedIds, maxRows, projection.tree.totalNodeCount],
  );
  const clampedSelection =
    visible.rows.length > 0 ? Math.min(selectedIndex, visible.rows.length - 1) : 0;

  useInput((ch, key) => {
    if (key.escape || ch === "q" || (key.ctrl && ch === "c")) {
      onClose();
      return;
    }
    if (ch === "0") {
      setZoom(0);
      return;
    }
    if (ch === "1") {
      setZoom(1);
      return;
    }
    if (ch === "2") {
      setZoom(2);
      return;
    }
    if (zoom !== 1) return;
    if (ch === "j" || key.downArrow) {
      setSelectedIndex((prev) => Math.min(Math.max(0, visible.rows.length - 1), prev + 1));
      return;
    }
    if (ch === "k" || key.upArrow) {
      setSelectedIndex((prev) => Math.max(0, prev - 1));
      return;
    }
    if (key.return || key.rightArrow || ch === " ") {
      const target = visible.rows[clampedSelection];
      if (target !== undefined && target.childCount > 0) {
        setExpandedIds((prev) => {
          const next = new Set(prev);
          if (next.has(target.id)) next.delete(target.id);
          else next.add(target.id);
          return next;
        });
      }
      return;
    }
    if (key.leftArrow) {
      const target = visible.rows[clampedSelection];
      if (target !== undefined && expandedIds.has(target.id)) {
        setExpandedIds((prev) => {
          const next = new Set(prev);
          next.delete(target.id);
          return next;
        });
      }
    }
  });

  return (
    <Box
      borderStyle="round"
      borderColor={theme.glow}
      {...(theme.panel !== undefined ? { backgroundColor: theme.panel } : {})}
      flexDirection="column"
      paddingX={1}
    >
      <Box justifyContent="space-between">
        <Text color={theme.highlight} bold>{`⧉ swarm watch · zoom ${zoom}`}</Text>
        <Text color={theme.dim}>
          {"0 ribbon · 1 tree · 2 board · ↑↓/jk · Enter expand · q close"}
        </Text>
      </Box>
      <SwarmFabricBoardPanel
        theme={theme}
        projection={projection}
        zoom={zoom}
        expandedIds={expandedIds}
        selectedIndex={clampedSelection}
        maxRows={maxRows}
      />
    </Box>
  );
}
