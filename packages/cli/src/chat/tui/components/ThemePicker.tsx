/**
 * Interactive `/theme` live side-by-side diff preview picker (adopted from Codex `theme_picker.rs`).
 *
 * Split-pane modal: fuzzy-filterable list of all themes from `TUI_THEME_NAMES` on the left, live
 * syntax-highlighted TypeScript diff hunk (`+`/`-`/context + line numbers + subtle tints) on the right
 * updating instantaneously as you move `↑`/`↓` before `Enter` commits (and reverting cleanly on `Esc`).
 *
 * Designed to be lazy-loaded via `laterScreen` (ZERO startup import cost).
 */
import { Box, Text } from "ink";
import { useMemo } from "react";
import { cellWidth, cutToCells, padToCells } from "../../cell-width.js";
import { useLiveState } from "../live-state.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import { highlightLines, type SyntaxKind } from "../syntax-highlight.js";
import { type Roles, resolveTuiTheme, rolesOf, textOnCard } from "../theme.js";
import { TUI_THEME_NAMES } from "../theme-catalog.js";
import { TUI_THEME_OPERATOR_GLOSSES } from "../theme-operator-copy.js";
import { customThemeList, resolveDesignerTheme } from "../themes.js";
import type { WithTheme } from "../types.js";
import { linesInView } from "./ChoiceScreen.js";

export interface ThemePickerEntry {
  readonly name: string;
  readonly label: string;
  readonly description?: string;
  readonly appearance?: "dark" | "light";
  readonly swatches?: readonly string[];
}

export interface ThemePreviewDiffLine {
  readonly lineNumber: number;
  readonly kind: "context" | "del" | "add";
  readonly code: string;
}

/** Realistic TypeScript diff hunk rendered live in the right-hand preview pane. */
export const THEME_PREVIEW_DIFF_HUNK: readonly ThemePreviewDiffLine[] = [
  { lineNumber: 31, kind: "context", code: "// Summarize active workspace sessions for the HUD" },
  {
    lineNumber: 32,
    kind: "context",
    code: "export function summarize(items: readonly Session[]): string {",
  },
  { lineNumber: 33, kind: "del", code: "  const active = items.filter((s) => s.active).length;" },
  {
    lineNumber: 33,
    kind: "add",
    code: "  const active = items.filter((s) => s.isActive() && s.tokens > 0);",
  },
  {
    lineNumber: 34,
    kind: "context",
    code: "  const names = active.map((s) => s.name).slice(0, 3);",
  },
  { lineNumber: 35, kind: "del", code: '  return `${active} active: ${names.join(", ")}`;' },
  {
    lineNumber: 35,
    kind: "add",
    code: '  const extra = active.length > 3 ? ` (+${active.length - 3})` : "";',
  },
  {
    lineNumber: 36,
    kind: "add",
    code: '  return `${active.length} active: ${names.join(", ")}${extra}`.trim();',
  },
  { lineNumber: 37, kind: "context", code: "}" },
];

export interface ThemePickerProps extends WithTheme {
  /** Currently active theme name when the picker opened (also the Esc revert target). */
  readonly currentName: string;
  /** Optional explicit catalog override (defaults dynamically to `TUI_THEME_NAMES` + designer/custom themes). */
  readonly themes?: readonly ThemePickerEntry[];
  /** Fired immediately whenever highlight moves or filter changes, without persisting. */
  readonly onPreview: (name: string) => void;
  /** Fired on Enter: commits and persists the selected theme. */
  readonly onCommit: (name: string) => void;
  /** Fired on Esc: reverts live preview back to `currentName` and closes the picker. */
  readonly onCancel: () => void;
  /** Terminal width (defaults to 120). */
  readonly columns?: number;
  /** Terminal height: the modal leaves the rows for the question that stands above it, and for the bottom of the screen. */
  readonly rows?: number;
  /** Words that name no theme, and everything pasted: they are the message, and the owner closes the picker. */
  readonly onText?: (text: string, isPaste: boolean) => void;
}

/** Below this height the modal has neither its sentence nor its empty rows. */
const COMPACT_BELOW_ROWS = 30;
/** Outside the modal: the question on which Omega works with an empty row above it, what runs, and the bottom rows. */
const ROWS_OUTSIDE = 7;
/** Borders, title, sentence, gap; gap, keys. */
const ROWS_AROUND_PANES = 7;
/** Borders, title, keys. */
const ROWS_AROUND_PANES_COMPACT = 4;
/** The filter and the two rows of arrows; one more is empty where there is room. */
const ROWS_AROUND_THEMES = 3;
/** Name, sentence, line, head of the change, and its lines. */
const PREVIEW_ROWS = 4 + THEME_PREVIEW_DIFF_HUNK.length;
const DEFAULT_THEME_ROWS = 10;

/** How the modal fits a window of so many rows: whether it is compact, how many themes are seen at once, and how high its two panes are. */
export function themePickerRoom(rows: number | undefined): {
  readonly isCompact: boolean;
  readonly themes: number;
  readonly paneRows: number;
} {
  const isCompact = rows !== undefined && rows < COMPACT_BELOW_ROWS;
  const aroundThemes = ROWS_AROUND_THEMES + (isCompact ? 0 : 1);
  if (rows === undefined)
    return {
      isCompact,
      themes: DEFAULT_THEME_ROWS,
      paneRows: Math.max(PREVIEW_ROWS, DEFAULT_THEME_ROWS + aroundThemes),
    };
  const around = isCompact ? ROWS_AROUND_PANES_COMPACT : ROWS_AROUND_PANES;
  const paneRows = Math.max(aroundThemes + 2, rows - ROWS_OUTSIDE - around);
  return { isCompact, themes: paneRows - aroundThemes, paneRows };
}

/** Build the live theme entry catalog dynamically from `TUI_THEME_NAMES` + designer/custom registries. */
export function buildThemePickerEntries(): readonly ThemePickerEntry[] {
  const customs = customThemeList();
  return TUI_THEME_NAMES.map((name): ThemePickerEntry => {
    const designer = resolveDesignerTheme(name);
    const custom = customs.find((item) => item.id === name);
    const description =
      custom !== undefined && custom.adjustments.length > 0
        ? `contrast adjusted: ${custom.adjustments.join(", ")}`
        : (TUI_THEME_OPERATOR_GLOSSES[name] ?? designer?.description);
    const appearance =
      designer?.appearance ??
      (name.includes("light")
        ? "light"
        : name === "plain" || name === "auto" || name === "terminal"
          ? undefined
          : "dark");
    const swatches = designer?.swatches ?? custom?.swatches;
    return {
      name,
      label: custom?.label ?? designer?.label ?? name,
      ...(description !== undefined ? { description } : {}),
      ...(appearance !== undefined ? { appearance } : {}),
      ...(swatches !== undefined ? { swatches } : {}),
    };
  });
}

/** Score a candidate string against a lowercase fuzzy query (lower is better; `undefined` = no match). */
function fuzzyScore(candidate: string, query: string): number | undefined {
  const hay = candidate.toLowerCase();
  if (hay === query) return 0;
  if (hay.startsWith(query)) return 10 + (hay.length - query.length);
  const idx = hay.indexOf(query);
  if (idx >= 0) return 100 + idx * 2 + (hay.length - query.length);
  let qi = 0;
  let gaps = 0;
  let lastMatch = -1;
  for (let i = 0; i < hay.length && qi < query.length; i += 1) {
    if (hay[i] === query[qi]) {
      if (lastMatch >= 0) gaps += i - lastMatch - 1;
      lastMatch = i;
      qi += 1;
    }
  }
  if (qi < query.length) return undefined;
  return 500 + gaps * 3 + (hay.length - query.length);
}

/** Fuzzy-filter and rank theme entries by `name`, `label`, and `description`. */
export function filterThemeEntries(
  entries: readonly ThemePickerEntry[],
  rawQuery: string,
): readonly ThemePickerEntry[] {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) return entries;
  // Several words are looked for as they are written. Letter by letter a sentence would be found in nearly every description.
  if (/\s/u.test(query)) {
    const words = query.split(/\s+/u);
    return entries.filter(({ name, label, description = "" }) => {
      const all = `${name} ${label} ${description}`.toLowerCase();
      return words.every((word) => all.includes(word));
    });
  }
  const scored: {
    readonly entry: ThemePickerEntry;
    readonly score: number;
    readonly index: number;
  }[] = [];
  entries.forEach((entry, index) => {
    const scores = [
      fuzzyScore(entry.name, query),
      fuzzyScore(entry.label, query),
      entry.description !== undefined ? fuzzyScore(entry.description, query) : undefined,
    ].filter((s): s is number => s !== undefined);
    if (scores.length === 0) return;
    const best = Math.min(scores[0]!, ...scores.slice(1).map((s) => s + 25));
    scored.push({ entry, score: best, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((item) => item.entry);
}

/** Map a syntax token kind onto the previewed theme's semantic palette roles. */
function syntaxColor(kind: SyntaxKind, roles: Roles, fallback: string): string {
  switch (kind) {
    case "keyword":
      return roles.keyword;
    case "function":
      return roles.call;
    case "string":
      return roles.quoted;
    case "number":
      return roles.number;
    case "type":
    case "builtin":
      return roles.omega;
    case "comment":
      return roles.dim;
    case "diffAdd":
      return roles.good;
    case "diffDel":
      return roles.bad;
    case "diffMeta":
      return roles.accent;
    default:
      return fallback;
  }
}

export function ThemePicker({
  theme,
  currentName,
  themes,
  onPreview,
  onCommit,
  onCancel,
  onText,
  columns = 120,
  rows,
}: ThemePickerProps) {
  const { isCompact, themes: visibleRows, paneRows } = themePickerRoom(rows);
  const allEntries = useMemo(() => themes ?? buildThemePickerEntries(), [themes]);
  const initialIndex = useMemo(() => {
    const found = allEntries.findIndex((entry) => entry.name === currentName);
    return found >= 0 ? found : 0;
  }, [allEntries, currentName]);

  const [query, setQuery, liveQuery] = useLiveState("");
  const [selectedIndex, setSelectedIndex, liveSelectedIndex] = useLiveState(initialIndex);

  const filtered = useMemo(() => filterThemeEntries(allEntries, query), [allEntries, query]);
  const clampedIndex = filtered.length === 0 ? 0 : Math.min(selectedIndex, filtered.length - 1);
  const highlighted = filtered[clampedIndex];

  // Resolve the highlighted theme live so the diff pane immediately reflects the exact palette.
  const previewTheme = useMemo(
    () => (highlighted !== undefined ? resolveTuiTheme(highlighted.name) : theme),
    [highlighted, theme],
  );
  const previewRoles = useMemo(() => rolesOf(previewTheme), [previewTheme]);
  const highlightedDiffLines = useMemo(
    () =>
      highlightLines(
        THEME_PREVIEW_DIFF_HUNK.map((row) => row.code),
        "typescript",
      ),
    [],
  );

  const applySelection = (nextEntries: readonly ThemePickerEntry[], nextIdx: number): void => {
    if (nextEntries.length === 0) {
      setSelectedIndex(0);
      return;
    }
    const clamped = Math.min(Math.max(0, nextIdx), nextEntries.length - 1);
    setSelectedIndex(clamped);
    const chosen = nextEntries[clamped];
    if (chosen !== undefined) {
      onPreview(chosen.name);
    }
  };

  const lookFor = (nextQuery: string): void => {
    setQuery(nextQuery);
    applySelection(filterThemeEntries(allEntries, nextQuery), 0);
  };
  /** What was typed is a message: it goes to the message box, and the look is again what it was. */
  const giveAway = (text: string, isPaste: boolean): "closed" | undefined => {
    if (onText === undefined) return undefined;
    onText(text, isPaste);
    return "closed";
  };
  usePickerInput(
    (ch, key) => {
      const curQuery = liveQuery();
      const curFiltered = filterThemeEntries(allEntries, curQuery);
      const curIdx = Math.min(liveSelectedIndex(), Math.max(0, curFiltered.length - 1));

      if (key.escape) {
        onCancel();
        return "closed";
      }
      if (key.return) {
        const picked = curFiltered[curIdx];
        if (picked !== undefined) {
          onCommit(picked.name);
          return "closed";
        }
        return giveAway(curQuery, false);
      }
      if (key.upArrow || (key.ctrl && ch.toLowerCase() === "p")) {
        applySelection(curFiltered, curIdx - 1);
        return undefined;
      }
      if (key.downArrow || (key.ctrl && ch.toLowerCase() === "n")) {
        applySelection(curFiltered, curIdx + 1);
        return undefined;
      }
      if (key.pageUp) {
        applySelection(curFiltered, curIdx - Math.max(1, visibleRows - 1));
        return undefined;
      }
      if (key.pageDown) {
        applySelection(curFiltered, curIdx + Math.max(1, visibleRows - 1));
        return undefined;
      }
      if (key.ctrl && ch.toLowerCase() === "u") {
        if (curQuery.length > 0) {
          setQuery("");
          const resetList = filterThemeEntries(allEntries, "");
          const prevTarget = curFiltered[curIdx]?.name ?? currentName;
          const nextIdx = Math.max(
            0,
            resetList.findIndex((e) => e.name === prevTarget),
          );
          applySelection(resetList, nextIdx);
        }
        return undefined;
      }
      if (key.backspace || key.delete) {
        if (curQuery.length > 0) {
          const nextQuery = curQuery.slice(0, -1);
          setQuery(nextQuery);
          const nextList = filterThemeEntries(allEntries, nextQuery);
          applySelection(nextList, 0);
        }
        return undefined;
      }
      if (key.ctrl || key.meta) return undefined;
      const typed = filterChunkText(ch);
      if (typed === undefined) return undefined;
      const nextQuery = (curQuery + typed).trimStart();
      // One word can be a slip of the finger. Several that name no theme are the begin of a message.
      const isMessage =
        /\S\s/u.test(nextQuery) && filterThemeEntries(allEntries, nextQuery).length === 0;
      if (isMessage && giveAway(nextQuery, false) === "closed") return "closed";
      lookFor(nextQuery);
      return undefined;
    },
    {
      // The name of a theme is looked for. Everything else that is pasted is kept for the message, with its lines.
      onPaste: (text) => {
        const whole = liveQuery() + text;
        const isName = !text.includes("\n") && filterThemeEntries(allEntries, whole).length > 0;
        if (isName || onText === undefined) lookFor(whole.replace(/\s+/gu, " "));
        else onText(whole, true);
      },
    },
  );

  const modalWidth = Math.max(56, Math.min(columns - 2, 136));
  const innerWidth = modalWidth - 4;
  const sideBySide = innerWidth >= 72;
  const leftWidth = sideBySide
    ? Math.max(28, Math.min(44, Math.floor(innerWidth * 0.36)))
    : innerWidth;
  const rightWidth = sideBySide ? Math.max(30, innerWidth - leftWidth - 3) : innerWidth;
  const { start, end } = linesInView(filtered.length, clampedIndex, visibleRows);
  const hasAbove = start > 0;
  const hasBelow = end < filtered.length;

  const baseInk = textOnCard(previewTheme);
  const surfaceBg = previewRoles.surface;
  const plateBg = previewRoles.plate;
  const borderColor = previewTheme.border || previewRoles.dim;

  const listPane = (
    <Box flexDirection="column" width={leftWidth} flexShrink={0}>
      <Box marginBottom={isCompact ? 0 : 1}>
        <Text
          wrap="truncate-end"
          color={query.length === 0 ? previewRoles.dim : previewRoles.bright}
          bold={query.length > 0}
        >
          {query.length === 0
            ? "Type to filter themes..."
            : `Filter: ${cutToCells(query, Math.max(8, leftWidth - 10))}▎`}
        </Text>
      </Box>
      <Text color={previewRoles.dim}>{hasAbove ? "↑" : " "}</Text>
      {filtered.length === 0 ? (
        <Text color={previewRoles.muted} wrap="truncate-end">
          {onText === undefined
            ? "No matching themes"
            : "No matching themes · enter: use as message"}
        </Text>
      ) : (
        filtered.slice(start, end).map((entry, offset) => {
          const idx = start + offset;
          const isSelected = idx === clampedIndex;
          const isCurrent = entry.name === currentName;
          const suffix = isCurrent ? " (current)" : "";
          const swatchBudget = entry.swatches !== undefined && entry.swatches.length > 0 ? 7 : 0;
          const labelRoom = Math.max(8, leftWidth - 3 - swatchBudget);
          const rawLabel = `${entry.name}${suffix}`;
          const shownLabel = padToCells(cutToCells(rawLabel, labelRoom), labelRoom);
          const rowBg = isSelected && plateBg !== undefined ? { backgroundColor: plateBg } : {};
          const fg = isSelected
            ? plateBg !== undefined
              ? previewRoles.plateInk
              : previewRoles.accent
            : previewRoles.text;
          return (
            <Box key={entry.name} width={leftWidth} {...rowBg}>
              <Text bold={isSelected} color={isSelected ? previewRoles.accent : previewRoles.dim}>
                {isSelected ? "❯ " : "  "}
              </Text>
              <Text bold={isSelected} color={fg} inverse={isSelected && plateBg === undefined}>
                {shownLabel}
              </Text>
              {entry.swatches !== undefined && entry.swatches.length > 0 ? (
                <Text>
                  {" "}
                  {entry.swatches.slice(0, 3).map((hex, swatchIdx) => (
                    <Text key={`${entry.name}-s-${swatchIdx}`} color={hex}>
                      ██
                    </Text>
                  ))}
                </Text>
              ) : null}
            </Box>
          );
        })
      )}
      <Text color={previewRoles.dim}>{hasBelow ? "↓" : " "}</Text>
    </Box>
  );

  const previewTitle =
    highlighted !== undefined ? `${highlighted.label} (${highlighted.name})` : "Preview";
  const previewAppearance =
    highlighted?.appearance !== undefined ? ` [${highlighted.appearance}]` : "";
  const previewPane = (
    <Box flexDirection="column" width={rightWidth} flexShrink={0}>
      <Box justifyContent="space-between" width={rightWidth}>
        <Text bold color={previewRoles.ice}>
          {cutToCells(`${previewTitle}${previewAppearance}`, Math.max(12, rightWidth - 14))}
        </Text>
        {highlighted?.swatches !== undefined ? (
          <Text>
            {highlighted.swatches.map((hex, idx) => (
              <Text key={`hdr-sw-${idx}`} color={hex}>
                ██
              </Text>
            ))}
          </Text>
        ) : null}
      </Box>
      <Text color={previewRoles.muted} wrap="truncate-end">
        {cutToCells(highlighted?.description ?? "Live syntax & diff preview", rightWidth)}
      </Text>
      <Text color={previewRoles.dim}>{"─".repeat(Math.max(8, rightWidth))}</Text>
      <Box
        flexDirection="column"
        width={rightWidth}
        {...(surfaceBg !== undefined ? { backgroundColor: surfaceBg } : {})}
      >
        <Text color={previewRoles.accent} bold wrap="truncate-end">
          {cutToCells("@@ -31,6 +31,8 @@ src/chat/session-summary.ts", rightWidth)}
        </Text>
        {THEME_PREVIEW_DIFF_HUNK.map((row, rowIdx) => {
          const tokens = highlightedDiffLines[rowIdx] ?? [
            { text: row.code, kind: "plain" as const },
          ];
          const sign = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
          const numText = `${String(row.lineNumber).padStart(3, " ")} `;
          const signColor =
            row.kind === "add"
              ? previewRoles.good
              : row.kind === "del"
                ? previewRoles.bad
                : previewRoles.dim;
          const lineBg =
            row.kind === "add"
              ? previewRoles.added
              : row.kind === "del"
                ? previewRoles.removed
                : surfaceBg;
          const bgProps = lineBg !== undefined ? { backgroundColor: lineBg } : {};
          const codeFallback =
            row.kind === "add" && previewRoles.added === undefined
              ? previewRoles.good
              : row.kind === "del" && previewRoles.removed === undefined
                ? previewRoles.bad
                : baseInk;
          const codeRoom = Math.max(8, rightWidth - cellWidth(numText) - 2);
          let remaining = codeRoom;
          const clippedTokens: { readonly text: string; readonly kind: SyntaxKind }[] = [];
          for (const tok of tokens) {
            if (remaining <= 0) break;
            const clipped = cutToCells(tok.text, remaining);
            if (clipped.length > 0) {
              clippedTokens.push({ text: clipped, kind: tok.kind });
              remaining -= cellWidth(clipped);
            }
          }
          const padRight = remaining > 0 && lineBg !== undefined ? " ".repeat(remaining) : "";
          return (
            <Text key={`diff-${rowIdx}`} wrap="truncate-end" {...bgProps}>
              <Text color={row.kind === "context" ? previewRoles.dim : signColor} {...bgProps}>
                {numText}
              </Text>
              <Text color={signColor} bold={row.kind !== "context"} {...bgProps}>
                {`${sign} `}
              </Text>
              {clippedTokens.map((tok, tokIdx) => (
                <Text
                  key={`t-${rowIdx}-${tokIdx}`}
                  color={syntaxColor(tok.kind, previewRoles, codeFallback)}
                  {...bgProps}
                >
                  {tok.text}
                </Text>
              ))}
              {padRight}
            </Text>
          );
        })}
      </Box>
    </Box>
  );

  const countLabel =
    query.length > 0
      ? `${filtered.length} of ${allEntries.length} themes`
      : `${allEntries.length} themes`;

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
        <Text bold color={previewRoles.bright}>
          ✦ Select Syntax Theme
        </Text>
        <Text color={previewRoles.muted}>{countLabel}</Text>
      </Box>
      {isCompact ? null : (
        <Text color={previewRoles.muted}>Move up/down to live preview themes</Text>
      )}
      <Box
        marginTop={isCompact ? 0 : 1}
        flexDirection={sideBySide ? "row" : "column"}
        width={innerWidth}
        height={paneRows}
        overflow="hidden"
      >
        {listPane}
        {sideBySide ? (
          <Box flexDirection="column" marginX={1} flexShrink={0}>
            {Array.from({ length: paneRows }, (_, idx) => (
              <Text key={`div-${idx}`} color={previewRoles.dim}>
                │
              </Text>
            ))}
          </Box>
        ) : null}
        {/* A narrow window has room for the list alone: the whole screen shows each theme anyway. */}
        {sideBySide ? previewPane : null}
      </Box>
      <Box marginTop={isCompact ? 0 : 1} justifyContent="space-between" width={innerWidth}>
        <Text color={previewRoles.dim} wrap="truncate-end">
          ↑/↓ preview · type filter · enter select · esc back
        </Text>
        {highlighted !== undefined && highlighted.name !== currentName ? (
          <Text color={previewRoles.accent}>previewing {highlighted.name}</Text>
        ) : null}
      </Box>
    </Box>
  );
}
