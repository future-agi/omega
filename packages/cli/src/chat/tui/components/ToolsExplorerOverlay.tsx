import { Box, Text } from "ink";
import { useMemo } from "react";
import type { GatewayCatalogTool } from "../../../gateway-client.js";
import type { WithTheme } from "../types.js";
import { useLiveState } from "../live-state.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import { boundedOverlayWidth } from "./overlay-width.js";

export interface ToolsExplorerOverlayProps extends WithTheme {
  readonly tools: readonly GatewayCatalogTool[];
  readonly totalCatalogCount?: number;
  readonly initialQuery?: string;
  readonly loading?: boolean;
  readonly columns?: number;
  readonly maxVisible?: number;
  readonly onQueryChange?: (query: string) => void;
  readonly onSelect?: (tool: GatewayCatalogTool) => void;
  readonly onClose?: () => void;
}

/** The tools whose name, connector, category or description hold every word of `query`; all of them for an empty search. */
function matchingTools(tools: readonly GatewayCatalogTool[], query: string): readonly GatewayCatalogTool[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return tools;
  return tools.filter((tool) => {
    const hay = `${tool.name} ${tool.connector} ${tool.category} ${tool.description}`.toLowerCase();
    return terms.every((term) => hay.includes(term));
  });
}

/**
 * Interactive `/tools` quick-search overlay across Gateway's 2,000+ tools and local/MCP tools.
 */
export function ToolsExplorerOverlay({
  theme,
  tools,
  totalCatalogCount,
  initialQuery = "",
  loading = false,
  columns,
  maxVisible = 10,
  onQueryChange,
  onSelect,
  onClose
}: ToolsExplorerOverlayProps) {
  // The key handler works from the live copies: Enter can come before the screen shows what was typed.
  const [query, setQuery, liveQuery] = useLiveState(initialQuery);
  const [selectedIdx, setSelectedIdx, liveSelectedIdx] = useLiveState(0);

  const filtered = useMemo(() => matchingTools(tools, query), [tools, query]);

  const clampedIdx = filtered.length === 0 ? 0 : Math.min(selectedIdx, filtered.length - 1);
  const windowStart = Math.max(0, Math.min(clampedIdx - Math.floor(maxVisible / 2), Math.max(0, filtered.length - maxVisible)));
  const visible = filtered.slice(windowStart, windowStart + maxVisible);

  const search = (next: string): void => {
    setQuery(next);
    setSelectedIdx(0);
    onQueryChange?.(next);
  };

  usePickerInput((ch, key, pasted) => {
    if (pasted) {
      search(liveQuery() + (filterChunkText(ch) ?? ""));
      return;
    }
    if (key.escape || (key.ctrl && ch === "c")) {
      onClose?.();
      return "closed";
    }
    const rows = matchingTools(tools, liveQuery());
    const last = Math.max(0, rows.length - 1);
    const at = Math.min(liveSelectedIdx(), last);
    if (key.return) {
      const chosen = rows[at];
      if (onSelect === undefined) onClose?.();
      else if (chosen === undefined) return;
      else onSelect(chosen);
      return "closed";
    }
    if (key.upArrow) { setSelectedIdx(Math.max(0, at - 1)); return; }
    if (key.downArrow) { setSelectedIdx(Math.min(last, at + 1)); return; }
    if (key.backspace || key.delete) { search(liveQuery().slice(0, -1)); return; }
    const text = !key.ctrl && !key.meta && !key.tab ? filterChunkText(ch) : undefined;
    if (text !== undefined) search(liveQuery() + text);
  });

  const totalLabel = (totalCatalogCount ?? tools.length).toLocaleString("en-US");
  const maxWidth = boundedOverlayWidth(columns, 118);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.accent}
      backgroundColor={theme.panel}
      paddingX={2}
      paddingY={1}
      {...(maxWidth !== undefined ? { width: maxWidth } : {})}
    >
      <Box>
        <Text color={theme.highlight} bold>{"⚡ Omega Tool Explorer"}</Text>
        <Text color={theme.muted}>{`  (${filtered.length} shown · ${totalLabel} catalog tools)`}</Text>
      </Box>
      <Box marginTop={1}>
        <Text color={theme.accent} bold>{"Search ▸ "}</Text>
        <Text color={query ? theme.text : theme.dim}>
          {query || "search github, stripe, slack, jira, postgres, linear…"}
        </Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        {loading ? (
          <Text color={theme.muted}>{"Querying Future AGI Gateway tool catalog…"}</Text>
        ) : visible.length === 0 ? (
          <Text color={theme.warn}>{`No tools match "${query}".`}</Text>
        ) : (
          visible.map((tool, offset) => {
            const idx = windowStart + offset;
            const active = idx === clampedIdx;
            return (
              <Text key={tool.id} wrap="truncate-end">
                <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
                <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>
                  {tool.name}
                </Text>
                <Text color={theme.accent}>{`  [${tool.connector}]`}</Text>
                <Text color={theme.muted}>{`  ${tool.description}`}</Text>
              </Text>
            );
          })
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={theme.dim}>{"Type to search 2,000+ tools · ↑/↓ navigate · Enter inspect · Esc close"}</Text>
      </Box>
    </Box>
  );
}
