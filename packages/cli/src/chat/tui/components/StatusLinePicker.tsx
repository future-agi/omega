/**
 * Interactive `/statusline` customizer with live preview (adopted from Codex `status_line_setup.rs`, `#17827`).
 *
 * Multi-select checkboxes (`Space` toggle, `←`/`→` reorder, `[x] Use theme colors`) covering all 11
 * customizable status-line items (`model`, `cwd`, `git-branch`, `branch-diff`, `context-remaining`,
 * `context-used`, `session-cost`, `cache-hit`, `active-agents`, `approval-mode`, `thread-name`) with
 * a live preview row rendered directly inside the modal.
 *
 * Designed to be lazy-loaded via `laterScreen` (ZERO startup import cost).
 */
import { Box, Text } from "ink";
import { useMemo } from "react";
import { cutToCells, padToCells } from "../../cell-width.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import {
  DEFAULT_STATUS_LINE_ITEMS,
  DEFAULT_STATUS_LINE_THEME_COLORS,
  STATUS_LINE_ITEM_IDS,
  type StatusLineItemId,
} from "../preferences.js";
import { type Roles, rolesOf } from "../theme.js";
import type { WithTheme } from "../types.js";
import { linesInView } from "./ChoiceScreen.js";

export type StatusLinePreviewTone = "bright" | "accent" | "good" | "muted" | "waits" | "omega";

export interface StatusLineItemSpec {
  readonly id: StatusLineItemId;
  readonly label: string;
  readonly description: string;
  readonly defaultSample: string;
  readonly tone: StatusLinePreviewTone;
}

/** Complete catalog of the 11 customizable status-line items. */
export const STATUS_LINE_ITEM_CATALOG: readonly StatusLineItemSpec[] = [
  {
    id: "model",
    label: "model",
    description: "Current model name and reasoning effort",
    defaultSample: "Opus 5.6 · high",
    tone: "bright",
  },
  {
    id: "cwd",
    label: "cwd",
    description: "Current working directory",
    defaultSample: "~/omega-cli",
    tone: "muted",
  },
  {
    id: "git-branch",
    label: "git-branch",
    description: "Active Git branch name",
    defaultSample: "main",
    tone: "omega",
  },
  {
    id: "branch-diff",
    label: "branch-diff",
    description: "Working tree diff stats (+added -removed)",
    defaultSample: "+42 -8",
    tone: "good",
  },
  {
    id: "context-remaining",
    label: "context-remaining",
    description: "Percentage of context window remaining",
    defaultSample: "68% context left",
    tone: "good",
  },
  {
    id: "context-used",
    label: "context-used",
    description: "Tokens used in the current context window",
    defaultSample: "64k / 200k",
    tone: "muted",
  },
  {
    id: "session-cost",
    label: "session-cost",
    description: "Cumulative session spend",
    defaultSample: "$0.42",
    tone: "muted",
  },
  {
    id: "cache-hit",
    label: "cache-hit",
    description: "Prompt cache hit rate and warm TTL",
    defaultSample: "cache 94% · 4m",
    tone: "accent",
  },
  {
    id: "active-agents",
    label: "active-agents",
    description: "Running background tasks and swarm agents",
    defaultSample: "2 agents",
    tone: "waits",
  },
  {
    id: "approval-mode",
    label: "approval-mode",
    description: "Active tool approval policy",
    defaultSample: "asks first",
    tone: "bright",
  },
  {
    id: "thread-name",
    label: "thread-name",
    description: "Current session or thread title",
    defaultSample: "tui-overhaul",
    tone: "muted",
  },
] as const;

const SPEC_BY_ID: ReadonlyMap<StatusLineItemId, StatusLineItemSpec> = new Map(
  STATUS_LINE_ITEM_CATALOG.map((spec) => [spec.id, spec]),
);

/** Committed configuration returned by {@link StatusLinePickerProps.onCommit}. */
export interface StatusLineConfig {
  readonly items: readonly StatusLineItemId[];
  readonly useThemeColors: boolean;
}

/** Pure state model for {@link StatusLinePicker} (exported for deterministic unit testing). */
export interface StatusLinePickerState {
  /** All 11 items in current display/reorder sequence. */
  readonly order: readonly StatusLineItemId[];
  /** Enabled subset of `order`. */
  readonly enabled: ReadonlySet<StatusLineItemId>;
  /** `[x] Use theme colors` toggle. */
  readonly useThemeColors: boolean;
  /** Highlighted row index: `0` = Use theme colors toggle, `1..N` = item rows. */
  readonly cursor: number;
}

export interface StatusLinePreviewSegment {
  readonly id: StatusLineItemId;
  readonly text: string;
  readonly tone: StatusLinePreviewTone;
}

export interface StatusLinePickerProps extends WithTheme {
  /** Currently persisted ordered status-line items (defaults to `DEFAULT_STATUS_LINE_ITEMS`). */
  readonly initialItems?: readonly StatusLineItemId[];
  /** Whether theme colors are currently enabled (defaults to `DEFAULT_STATUS_LINE_THEME_COLORS`). */
  readonly initialThemeColors?: boolean;
  /** Optional live runtime sample values for the modal's preview row. */
  readonly previewValues?: Readonly<Partial<Record<StatusLineItemId, string>>>;
  /** Called on Enter with the ordered enabled items and theme-color flag. */
  readonly onCommit: (config: StatusLineConfig) => void;
  /** Called on Esc without saving changes. */
  readonly onCancel: () => void;
  /** Terminal width (defaults to 120). */
  readonly columns?: number;
  /** Terminal height: the modal never takes more rows than are free above the bottom of the screen. Without it every item has room. */
  readonly rows?: number;
}

/** Below this height the modal has neither its sentence nor its empty rows, so that the items keep the room. */
const COMPACT_BELOW_ROWS = 28;
/** Outside the modal: the bottom rows of the screen, and one row of the chat above. */
const ROWS_OUTSIDE = 3;
/** Borders, title, sentence, gap, filter, rule, theme colors, rule; gap, rule, preview, gap, keys. */
const ROWS_AROUND_ITEMS = 14;
/** The same without the sentence, the gaps and the two rules around the theme colors. */
const ROWS_AROUND_ITEMS_COMPACT = 8;

/** Both hints in one row. */
const HINTS_CELLS = 74;

/** How the modal fits a window of so many rows: whether it is compact, and how many rows its items and their arrows have. */
export function statusLinePickerRoom(rows: number | undefined): {
  readonly isCompact: boolean;
  readonly itemRows: number;
} {
  if (rows === undefined) return { isCompact: false, itemRows: Number.POSITIVE_INFINITY };
  const isCompact = rows < COMPACT_BELOW_ROWS;
  const around = isCompact ? ROWS_AROUND_ITEMS_COMPACT : ROWS_AROUND_ITEMS;
  return { isCompact, itemRows: Math.max(3, rows - ROWS_OUTSIDE - around) };
}

/** Build initial picker state: enabled items first in their saved order, followed by disabled catalog items. */
export function createStatusLinePickerState(
  initialItems: readonly StatusLineItemId[] = DEFAULT_STATUS_LINE_ITEMS,
  initialThemeColors = DEFAULT_STATUS_LINE_THEME_COLORS,
): StatusLinePickerState {
  const validEnabled: StatusLineItemId[] = [];
  const seen = new Set<StatusLineItemId>();
  for (const id of initialItems) {
    if (SPEC_BY_ID.has(id) && !seen.has(id)) {
      seen.add(id);
      validEnabled.push(id);
    }
  }
  const remaining = STATUS_LINE_ITEM_IDS.filter((id) => !seen.has(id));
  return {
    order: [...validEnabled, ...remaining],
    enabled: new Set(validEnabled),
    useThemeColors: initialThemeColors,
    cursor: 0,
  };
}

/** Extract the final ordered configuration from picker state. */
export function statusLineConfigFromState(state: StatusLinePickerState): StatusLineConfig {
  return {
    items: state.order.filter((id) => state.enabled.has(id)),
    useThemeColors: state.useThemeColors,
  };
}

/** Toggle the currently highlighted row (`0` = theme colors, `>= 1` = status-line item). */
export function toggleStatusLineRow(
  state: StatusLinePickerState,
  row = state.cursor,
): StatusLinePickerState {
  if (row === 0) {
    return { ...state, useThemeColors: !state.useThemeColors };
  }
  const itemIdx = row - 1;
  const id = state.order[itemIdx];
  if (id === undefined) return state;
  const nextEnabled = new Set(state.enabled);
  if (nextEnabled.has(id)) nextEnabled.delete(id);
  else nextEnabled.add(id);
  return { ...state, enabled: nextEnabled };
}

/**
 * Reorder a status-line item row earlier (`delta = -1`, `←`) or later (`delta = 1`, `→`).
 * Row `0` (theme colors toggle) is fixed and ignores reorder actions.
 */
export function reorderStatusLineRow(
  state: StatusLinePickerState,
  delta: -1 | 1,
  row = state.cursor,
): StatusLinePickerState {
  if (row <= 0) return state;
  const itemIdx = row - 1;
  const targetIdx = itemIdx + delta;
  if (
    itemIdx < 0 ||
    itemIdx >= state.order.length ||
    targetIdx < 0 ||
    targetIdx >= state.order.length
  ) {
    return state;
  }
  const nextOrder = [...state.order];
  const [moved] = nextOrder.splice(itemIdx, 1);
  nextOrder.splice(targetIdx, 0, moved!);
  return {
    ...state,
    order: nextOrder,
    cursor: targetIdx + 1,
  };
}

/** Build the ordered live preview segments rendered directly inside the modal. */
export function buildStatusLinePreviewSegments(
  state: Pick<StatusLinePickerState, "order" | "enabled">,
  previewValues?: Readonly<Partial<Record<StatusLineItemId, string>>>,
): readonly StatusLinePreviewSegment[] {
  const segments: StatusLinePreviewSegment[] = [];
  for (const id of state.order) {
    if (!state.enabled.has(id)) continue;
    const spec = SPEC_BY_ID.get(id);
    if (spec === undefined) continue;
    const custom = previewValues?.[id]?.trim();
    segments.push({
      id,
      text: custom !== undefined && custom.length > 0 ? custom : spec.defaultSample,
      tone: spec.tone,
    });
  }
  return segments;
}

function segmentColor(tone: StatusLinePreviewTone, roles: Roles, useThemeColors: boolean): string {
  if (!useThemeColors) return roles.text;
  switch (tone) {
    case "bright":
      return roles.bright;
    case "accent":
      return roles.accent;
    case "good":
      return roles.good;
    case "waits":
      return roles.waits;
    case "omega":
      return roles.omega;
    default:
      return roles.muted;
  }
}

export function StatusLinePicker({
  theme,
  initialItems = DEFAULT_STATUS_LINE_ITEMS,
  initialThemeColors = DEFAULT_STATUS_LINE_THEME_COLORS,
  previewValues,
  onCommit,
  onCancel,
  columns = 120,
  rows,
}: StatusLinePickerProps) {
  const [state, setState, liveState] = useLiveState<StatusLinePickerState>(
    createStatusLinePickerState(initialItems, initialThemeColors),
  );
  const [query, setQuery, liveQuery] = useLiveState("");

  const roles = useMemo(() => rolesOf(theme), [theme]);

  const filteredItemIndices = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return state.order.map((_, idx) => idx);
    return state.order.flatMap((id, idx) => {
      const spec = SPEC_BY_ID.get(id);
      const hay = `${id} ${spec?.description ?? ""}`.toLowerCase();
      return hay.includes(q) ? [idx] : [];
    });
  }, [state.order, query]);

  // Visible rows list: row 0 is always the `Use theme colors` toggle, followed by filtered item indices.
  const visibleRowMap = useMemo(
    () => [0, ...filteredItemIndices.map((itemIdx) => itemIdx + 1)],
    [filteredItemIndices],
  );

  usePickerInput((ch, key, pasted) => {
    const cur = liveState();
    const curQuery = liveQuery();
    const q = curQuery.trim().toLowerCase();
    const curFilteredItems =
      q.length === 0
        ? cur.order.map((_, idx) => idx)
        : cur.order.flatMap((id, idx) => {
            const spec = SPEC_BY_ID.get(id);
            return `${id} ${spec?.description ?? ""}`.toLowerCase().includes(q) ? [idx] : [];
          });
    const curRows = [0, ...curFilteredItems.map((idx) => idx + 1)];
    const curVisiblePos = Math.max(0, curRows.indexOf(cur.cursor));

    if (key.escape) {
      onCancel();
      return "closed";
    }
    if (key.return) {
      onCommit(statusLineConfigFromState(cur));
      return "closed";
    }
    if (ch === " " && !key.ctrl && !key.meta) {
      const targetRow = curRows[curVisiblePos] ?? cur.cursor;
      setState(toggleStatusLineRow(cur, targetRow));
      return undefined;
    }
    if (key.leftArrow && curQuery.length === 0) {
      setState(reorderStatusLineRow(cur, -1));
      return undefined;
    }
    if (key.rightArrow && curQuery.length === 0) {
      setState(reorderStatusLineRow(cur, 1));
      return undefined;
    }
    if (key.upArrow || (key.ctrl && ch.toLowerCase() === "p")) {
      const nextPos = Math.max(0, curVisiblePos - 1);
      setState({ ...cur, cursor: curRows[nextPos] ?? 0 });
      return undefined;
    }
    if (key.downArrow || (key.ctrl && ch.toLowerCase() === "n")) {
      const nextPos = Math.min(curRows.length - 1, curVisiblePos + 1);
      setState({ ...cur, cursor: curRows[nextPos] ?? 0 });
      return undefined;
    }
    if (key.ctrl && ch.toLowerCase() === "r") {
      setQuery("");
      setState(
        createStatusLinePickerState(DEFAULT_STATUS_LINE_ITEMS, DEFAULT_STATUS_LINE_THEME_COLORS),
      );
      return undefined;
    }
    if (key.ctrl && ch.toLowerCase() === "u") {
      if (curQuery.length > 0) setQuery("");
      return undefined;
    }
    if (key.backspace || key.delete) {
      if (curQuery.length > 0) {
        setQuery(curQuery.slice(0, -1));
      }
      return undefined;
    }
    if (!pasted && !key.ctrl && !key.meta && ch.length === 1 && ch > " ") {
      const nextQuery = curQuery + ch;
      setQuery(nextQuery);
      const nextLower = nextQuery.trim().toLowerCase();
      const firstMatch = cur.order.findIndex((id) => {
        const spec = SPEC_BY_ID.get(id);
        return `${id} ${spec?.description ?? ""}`.toLowerCase().includes(nextLower);
      });
      setState({ ...cur, cursor: firstMatch >= 0 ? firstMatch + 1 : 0 });
      return undefined;
    }
    return undefined;
  });

  const modalWidth = Math.max(60, Math.min(columns - 2, 112));
  const innerWidth = modalWidth - 4;
  const surfaceBg = roles.surface;
  const plateBg = roles.plate;
  const borderColor = theme.border || roles.dim;

  const enabledOrderIndex = useMemo(() => {
    const map = new Map<StatusLineItemId, number>();
    let rank = 1;
    for (const id of state.order) {
      if (state.enabled.has(id)) {
        map.set(id, rank);
        rank += 1;
      }
    }
    return map;
  }, [state.order, state.enabled]);

  const { isCompact, itemRows } = statusLinePickerRoom(rows);
  // Where not all of them fit, an arrow at each end takes a row.
  const itemWindowRoom =
    filteredItemIndices.length <= itemRows ? itemRows : Math.max(1, itemRows - 2);
  const selectedItemVisiblePos = Math.max(0, visibleRowMap.indexOf(state.cursor) - 1);
  const { start, end } = linesInView(
    filteredItemIndices.length,
    selectedItemVisiblePos,
    itemWindowRoom,
  );
  // Both rows stand as long as the list moves, so that nothing below it does.
  const hasArrows = end - start < filteredItemIndices.length;
  const previewSegments = useMemo(
    () => buildStatusLinePreviewSegments(state, previewValues),
    [state, previewValues],
  );

  const nameColWidth = 22;
  const descColWidth = Math.max(16, innerWidth - nameColWidth - 14);
  const themeRowSelected = state.cursor === 0;
  const themeRowBg = themeRowSelected && plateBg !== undefined ? { backgroundColor: plateBg } : {};

  return (
    <Box
      flexDirection="column"
      width={modalWidth}
      borderStyle="round"
      borderColor={borderColor}
      paddingX={1}
      {...(surfaceBg !== undefined ? { backgroundColor: surfaceBg } : {})}
    >
      <Box justifyContent="space-between" width={innerWidth}>
        <Text bold color={roles.bright}>
          ✦ Configure Status Line
        </Text>
        <Text color={roles.muted}>
          {`${state.enabled.size} of ${STATUS_LINE_ITEM_IDS.length} enabled`}
        </Text>
      </Box>
      {isCompact ? null : (
        <Text color={roles.muted} wrap="truncate-end">
          Select which items to display in the status line. Reorder active items with ←/→.
        </Text>
      )}

      <Box marginTop={isCompact ? 0 : 1}>
        <Text color={query.length === 0 ? roles.dim : roles.bright} bold={query.length > 0}>
          {query.length === 0
            ? "Type to filter items..."
            : `Filter: ${cutToCells(query, Math.max(8, innerWidth - 10))}▎`}
        </Text>
      </Box>

      {isCompact ? null : <Text color={roles.dim}>{"─".repeat(Math.min(34, innerWidth))}</Text>}

      <Box width={innerWidth} {...themeRowBg}>
        <Text bold={themeRowSelected} color={themeRowSelected ? roles.accent : roles.dim}>
          {themeRowSelected ? "❯ " : "  "}
        </Text>
        <Text
          bold={themeRowSelected}
          color={
            themeRowSelected && plateBg !== undefined
              ? roles.plateInk
              : state.useThemeColors
                ? roles.good
                : roles.muted
          }
        >
          {state.useThemeColors ? "[x]" : "[ ]"}
        </Text>
        <Text
          bold={themeRowSelected}
          color={themeRowSelected && plateBg !== undefined ? roles.plateInk : roles.bright}
          inverse={themeRowSelected && plateBg === undefined}
        >
          {` ${padToCells("Use theme colors", nameColWidth)}`}
        </Text>
        <Text
          color={themeRowSelected && plateBg !== undefined ? roles.plateInkQuiet : roles.muted}
          wrap="truncate-end"
        >
          {cutToCells("Apply colors from the active /theme", descColWidth)}
        </Text>
      </Box>

      {isCompact ? null : <Text color={roles.dim}>{"─".repeat(Math.min(34, innerWidth))}</Text>}

      {start > 0 ? <Text color={roles.dim}> ↑</Text> : hasArrows ? <Text> </Text> : null}
      {filteredItemIndices.length === 0 ? (
        <Text color={roles.muted}> No matching status line items</Text>
      ) : (
        filteredItemIndices.slice(start, end).map((itemIdx) => {
          const id = state.order[itemIdx]!;
          const spec = SPEC_BY_ID.get(id)!;
          const rowIndex = itemIdx + 1;
          const isSelected = state.cursor === rowIndex;
          const isChecked = state.enabled.has(id);
          const rank = enabledOrderIndex.get(id);
          const rankTag = rank !== undefined ? `#${String(rank).padStart(2, " ")}` : "   ";
          const rowBg = isSelected && plateBg !== undefined ? { backgroundColor: plateBg } : {};
          const fg = isSelected
            ? plateBg !== undefined
              ? roles.plateInk
              : roles.accent
            : isChecked
              ? roles.text
              : roles.muted;
          return (
            <Box key={id} width={innerWidth} {...rowBg}>
              <Text bold={isSelected} color={isSelected ? roles.accent : roles.dim}>
                {isSelected ? "❯ " : "  "}
              </Text>
              <Text
                bold={isSelected}
                color={
                  isSelected && plateBg !== undefined
                    ? roles.plateInk
                    : isChecked
                      ? roles.good
                      : roles.dim
                }
              >
                {isChecked ? "[x]" : "[ ]"}
              </Text>
              <Text
                bold={isSelected || isChecked}
                color={fg}
                inverse={isSelected && plateBg === undefined}
              >
                {` ${padToCells(spec.label, nameColWidth)}`}
              </Text>
              <Text color={isSelected && plateBg !== undefined ? roles.plateInkQuiet : roles.dim}>
                {`${rankTag}  `}
              </Text>
              <Text
                color={isSelected && plateBg !== undefined ? roles.plateInkQuiet : roles.muted}
                wrap="truncate-end"
              >
                {cutToCells(spec.description, descColWidth)}
              </Text>
            </Box>
          );
        })
      )}
      {end < filteredItemIndices.length ? (
        <Text color={roles.dim}> ↓</Text>
      ) : hasArrows ? (
        <Text> </Text>
      ) : null}

      <Box marginTop={isCompact ? 0 : 1} flexDirection="column" width={innerWidth}>
        <Text color={roles.dim}>{"─".repeat(innerWidth)}</Text>
        <Box
          width={innerWidth}
          {...(roles.box !== undefined ? { backgroundColor: roles.box } : {})}
        >
          {/* It never gives way to a long preview: its last blanks would go first. */}
          <Box flexShrink={0}>
            <Text bold color={state.useThemeColors ? roles.accent : roles.muted}>
              {" Preview  "}
            </Text>
          </Box>
          {previewSegments.length === 0 ? (
            <Text color={roles.dim}>(empty status line — press space to enable items)</Text>
          ) : (
            <Text wrap="truncate-end">
              {previewSegments.map((seg, idx) => (
                <Text key={seg.id}>
                  {idx > 0 ? (
                    <Text color={state.useThemeColors ? roles.dim : roles.muted}>{" · "}</Text>
                  ) : null}
                  <Text
                    bold={state.useThemeColors && seg.tone === "bright"}
                    color={segmentColor(seg.tone, roles, state.useThemeColors)}
                  >
                    {seg.text}
                  </Text>
                </Text>
              ))}
            </Text>
          )}
        </Box>
      </Box>

      <Box marginTop={isCompact ? 0 : 1} justifyContent="space-between" width={innerWidth}>
        <Text color={roles.dim} wrap="truncate-end">
          space toggle · ←/→ reorder · ↑/↓ move · enter save · esc back
        </Text>
        {innerWidth >= HINTS_CELLS ? <Text color={roles.dim}>ctrl+r reset</Text> : null}
      </Box>
    </Box>
  );
}
