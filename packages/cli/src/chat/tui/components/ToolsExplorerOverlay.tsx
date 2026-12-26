import { useMemo } from "react";
import type { GatewayCatalogTool } from "../../../gateway-client.js";
import type { WithTheme } from "../types.js";
import { useLiveState } from "../live-state.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import { ChoiceView } from "./ChoiceScreen.js";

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

/** `/tools`: the tools of the gateway and of the connectors, searched by typing. */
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

  const total = (totalCatalogCount ?? tools.length).toLocaleString("en-US");
  return (
    <ChoiceView
      theme={theme}
      title="Tools"
      notes={[
        query !== "" ? `› ${query}` : `Type to search ${total} tools.`,
        ...(loading ? ["One moment."] : filtered.length === 0 ? ["No tool has these words."] : []),
      ]}
      lines={loading ? [] : filtered.map((tool) => ({ words: tool.name, more: [tool.connector, tool.description].filter((part) => part !== "").join(" · ") }))}
      marked={clampedIdx}
      columns={columns}
      room={maxVisible}
    />
  );
}
