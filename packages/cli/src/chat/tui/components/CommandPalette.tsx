import { Box, Text, useStdout } from "ink";
import type { WithTheme } from "../types.js";
import type { TuiSlashCommandInfo } from "../slash.js";
import { searchCommands } from "../command-search.js";
import { slashDiscoveryHasCommandCenter } from "../slash-discovery.js";
import { slashMenuOffers, slashMenuOrder, slashMenuText } from "../slash-menu-words.js";
import { useLiveState } from "../live-state.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import {
  buildSlashCommandPreview,
  slashCommandOpensArgumentComposer,
} from "../slash-command-preview.js";
import { SlashCommandPreviewPanel } from "./SlashCommandPreviewPanel.js";
import {
  SLASH_MENU_ALL,
  SlashMenuTabStrip,
  slashMenuCategoryIds,
  slashMenuCategoryTabs,
  slashMenuNextCategory,
  slashMenuTabRows,
} from "./SlashMenu.js";

/** The palette never stretches past this; a full-width band of empty panel reads as a bug (S7). */
const PALETTE_MAX_WIDTH = 88;

/** At most this many result rows on screen at once, however tall the terminal; ↑/↓ scroll over every result. */
const PALETTE_MAX_RESULTS = 10;

/** The detail card's tallest form (SlashCommandPreviewPanel): header, usage, try, next and the effect line. */
const PALETTE_PREVIEW_MAX_LINES = 5;

/** Lines the palette never shows rows in: the two border lines, the search line, and the footer with its margin. */
const PALETTE_CHROME_LINES = 5;

/**
 * TUI-B09 (X19, audit p22-palette: at 60x20 the palette was 21 lines tall and its search line scrolled off the top).
 * How many result rows show, and whether the detail card fits, so the palette stays within `rows - 2` lines (the
 * status line under it, plus one spare). The card goes first; rows shrink only below four and never below one, so
 * under 9 rows (8 with no tab line) it is taller than that. With no known height (`rows` undefined) nothing is capped.
 */
export function commandPaletteLayout(
  rows: number | undefined,
  hasTabs: boolean,
): { readonly resultRows: number; readonly showPreview: boolean } {
  if (rows === undefined || !Number.isFinite(rows) || rows <= 0) {
    return { resultRows: PALETTE_MAX_RESULTS, showPreview: true };
  }
  const available = rows - 2 - PALETTE_CHROME_LINES - (hasTabs ? 1 : 0);
  if (available - PALETTE_PREVIEW_MAX_LINES >= 4) {
    return { resultRows: Math.min(PALETTE_MAX_RESULTS, available - PALETTE_PREVIEW_MAX_LINES), showPreview: true };
  }
  return { resultRows: Math.max(1, Math.min(PALETTE_MAX_RESULTS, available)), showPreview: false };
}

/** Hard one-line truncation with an ellipsis — the same rule SlashMenu applies to its own rows. */
function truncatePaletteText(text: string, max: number): string {
  if (max <= 0) {
    return "";
  }
  if (text.length <= max) {
    return text;
  }
  return max <= 1 ? "…" : `${text.slice(0, max - 1)}…`;
}

export interface CommandPaletteProps extends WithTheme {
  readonly commands: readonly TuiSlashCommandInfo[];
  readonly onSelect: (command: TuiSlashCommandInfo) => void;
  readonly onCancel: () => void;
  /** Terminal width — caps the overlay so it doesn't stretch to a full-width empty band (S7). */
  readonly columns?: number;
  /** Terminal height — caps the overlay ({@link commandPaletteLayout}); defaults to the live stdout rows. */
  readonly rows?: number;
}

/**
 * A fuzzy command palette over every command — type to filter, ↑/↓ to select, Enter to pick. Opened by
 * the `palette` keymap action (Ctrl-P by default; rebindable via /keymap — see keymap.ts).
 * Chrome stays minimal: search line, one tab strip, the result rows, a compact detail card, one footer.
 */
export function CommandPalette({ theme, commands, onSelect, onCancel, columns, rows }: CommandPaletteProps) {
  const { stdout } = useStdout();
  // The key handler works from the live copies: Enter can come before the screen shows what was typed.
  const [query, setQuery, liveQuery] = useLiveState("");
  const [sel, setSel, liveSel] = useLiveState(0);
  const [activeCategory, setActiveCategory, liveActiveCategory] = useLiveState<string | undefined>(undefined);
  const { allResults, activePaletteCategory, results, clamped, selected } = paletteRows(commands, query, activeCategory, sel);
  const selectedOpensArguments = selected !== undefined && slashCommandOpensArgumentComposer(selected);
  const tabs = slashMenuCategoryTabs(allResults, activePaletteCategory);
  const layout = commandPaletteLayout(rows ?? stdout?.rows, tabs.length > 0);
  // The visible rows follow the selection, so every result stays reachable with ↑/↓, however few rows fit.
  const windowStart = Math.max(0, Math.min(clamped - layout.resultRows + 1, results.length - layout.resultRows));
  const visibleResults = results.slice(windowStart, windowStart + layout.resultRows);
  const selectedPreview = selected !== undefined && layout.showPreview ? buildSlashCommandPreview(selected) : undefined;

  usePickerInput((input, key, pasted) => {
    const { categoryIds, activePaletteCategory, results, clamped, selected } =
      paletteRows(commands, liveQuery(), liveActiveCategory(), liveSel());
    const search = (next: string): void => {
      setQuery(next);
      setActiveCategory(undefined);
      setSel(0);
    };
    if (pasted) {
      search(liveQuery() + (filterChunkText(input) ?? ""));
      return;
    }
    // Ctrl-C closes like Esc (Ink reports it as `c` + ctrl; exitOnCtrlC is off app-wide).
    if (key.escape || (key.ctrl && input === "c")) { onCancel(); return "closed"; }
    if ((key.leftArrow || key.rightArrow) && categoryIds.length > 1) {
      const nextCategory = slashMenuNextCategory(categoryIds, activePaletteCategory, key.rightArrow ? 1 : -1);
      if (nextCategory !== undefined) {
        setActiveCategory(nextCategory);
        setSel(0);
        return;
      }
    }
    if (key.return) {
      if (selected === undefined) return;
      onSelect(stripCommandPaletteScore(selected));
      return "closed";
    }
    if (key.upArrow) { setSel(Math.max(0, clamped - 1)); return; }
    if (key.downArrow) { setSel(Math.min(Math.max(0, results.length - 1), clamped + 1)); return; }
    if (key.backspace || key.delete) { search(liveQuery().slice(0, -1)); return; }
    const text = !key.ctrl && !key.meta && !key.tab ? filterChunkText(input) : undefined;
    if (text !== undefined) search(liveQuery() + text);
  }, { breaksAreText: () => true }); // lines pasted without paste markers are a search, never a command to run

  const nameWidth = Math.min(Math.max(...visibleResults.map((r) => r.name.length), 8), 22);
  // The palette listed its rows as two unbudgeted sibling `Text` nodes. Ink wraps siblings
  // independently and interleaves the wrapped lines by position, so any row whose name+summary
  // overran the box did not reflow — it lost its selection gutter and dropped an orphaned tail
  // ("  /activity   show loading states, active-turn queue" / "             behavior…") into the
  // list. SlashMenu already pre-truncates every row for exactly this reason (QA #16); the palette
  // never got the same treatment. Budget here, and keep `wrap="truncate"` as the backstop.
  const boxWidth = columns !== undefined ? Math.min(columns, PALETTE_MAX_WIDTH) : PALETTE_MAX_WIDTH;
  const innerWidth = Math.max(20, boxWidth - 4);
  const summaryWidth = innerWidth - (2 + nameWidth + 2);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} paddingX={1} {...(columns !== undefined ? { width: boxWidth } : {})}>
      <Box>
        <Text color={theme.accent} bold>{"⌘ "}</Text>
        <Text color={theme.text}>{query.length > 0 ? query : ""}</Text>
        <Text color={theme.muted}>{query.length > 0 ? "" : "search commands…"}</Text>
      </Box>
      {tabs.length > 0 ? <SlashMenuTabStrip theme={theme} tabs={tabs} columns={boxWidth} /> : null}
      {results.length === 0 ? (
        <Text color={theme.muted}>{"  no matching commands — try /help all"}</Text>
      ) : (
        visibleResults.map((r, offset) => {
          const i = windowStart + offset;
          const name = r.name.length > nameWidth ? `${r.name.slice(0, nameWidth - 1)}…` : r.name.padEnd(nameWidth);
          const summary = truncatePaletteText(slashMenuText(r), summaryWidth);
          return (
            <Box key={r.name}>
              <Text wrap="truncate" color={i === clamped ? theme.accent : theme.muted}>{i === clamped ? "▸ " : "  "}</Text>
              <Text wrap="truncate" color={i === clamped ? theme.accent : theme.text} bold={i === clamped}>{name}</Text>
              {summary.length > 0 ? <Text wrap="truncate" color={theme.muted}>{`  ${summary}`}</Text> : null}
            </Box>
          );
        })
      )}
      {selectedPreview !== undefined ? (
        // The card must budget against the PALETTE's box, not the default 80 — without `columns` it
        // shredded its own fixed prefix at narrow widths ("abou/action …" for "about /actions").
        // `showSummary={false}`: the highlighted row two lines up already carries that summary.
        <SlashCommandPreviewPanel theme={theme} preview={selectedPreview} label="about" columns={boxWidth} showSummary={false} />
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.muted}>
          {tabs.length > 0
            ? `←/→ tabs · ↑/↓ select · enter ${selectedOpensArguments ? "fill args" : "run"} · esc close`
            : `↑/↓ select · enter ${selectedOpensArguments ? "fill args" : "run"} · esc close`}
        </Text>
      </Box>
    </Box>
  );
}

/** The rows of the palette for one search, open tab and selection. `results`: every one, not only those that fit. */
function paletteRows(commands: readonly TuiSlashCommandInfo[], query: string, activeCategory: string | undefined, sel: number) {
  const found = searchCommands(query, commands, commands.length);
  // Before anything is typed: the list a bare "/" shows, in its order.
  const allResults = query.trim().length === 0 && slashDiscoveryHasCommandCenter(commands)
    ? slashMenuOrder(found.filter(slashMenuOffers))
    : found;
  const categoryIds = slashMenuCategoryIds(allResults);
  const activePaletteCategory = activeCategory !== undefined && categoryIds.includes(activeCategory) ? activeCategory : SLASH_MENU_ALL;
  const results = slashMenuTabRows(allResults, activePaletteCategory);
  const clamped = Math.min(sel, Math.max(0, results.length - 1));
  return { allResults, categoryIds, activePaletteCategory, results, clamped, selected: results[clamped] };
}

function stripCommandPaletteScore(
  command: TuiSlashCommandInfo & { readonly score?: number },
): TuiSlashCommandInfo {
  const copy: Record<string, unknown> = { ...command };
  delete copy.score;
  return copy as unknown as TuiSlashCommandInfo;
}
