import { Box, Text, useStdout } from "ink";
import {
  SLASH_CORE_TIER,
  slashDiscoveryFlowGuide,
  slashDiscoveryHasCommandCenter,
  slashDiscoveryMenuGroup,
  slashDiscoveryRank,
  slashDiscoverySearchText,
  slashDiscoverySuggestions,
  slashDiscoveryVisibility,
  slashMenuGroupLabel,
  slashMenuGroupOrder,
  type SlashDiscoveryFlowGuide,
} from "../slash-discovery.js";
import { buildSlashCommandPreview, type SlashCommandPreviewRow } from "../slash-command-preview.js";
import { SlashCommandPreviewPanel, slashCommandPreviewPanelRows } from "./SlashCommandPreviewPanel.js";
import type { WithTheme } from "../types.js";

/** A slash command as shown in the menu. */
export interface SlashMenuEntry {
  readonly name: string;
  readonly summary: string;
  readonly aliases?: readonly string[];
  readonly usage?: string;
  readonly acceptsArgs?: boolean;
  readonly category?: string;
  readonly categoryLabel?: string;
  readonly turnEffect?: string;
  readonly effectLabel?: string;
  readonly safetyLabel?: string;
  readonly examples?: readonly string[];
  readonly safeNext?: readonly string[];
  /** Alias stub — matchable when typed, never listed in the menu. */
  readonly isAlias?: boolean;
  /** Rendered by the curated bare-"/" core view. */
  readonly coreTier?: boolean;
}

/** Max rows shown at once; extra matches collapse into a "… N more" hint. */
export const SLASH_MENU_MAX = 8;

/**
 * X01 (ROB-04) — rows a menu above the composer must leave free: the composer box (3 rows for the one-line
 * draft a menu opens on), its key-hint line, the status bar, and the one row Ink needs below every frame (a
 * frame as tall as the terminal makes Ink clear the screen AND the scrollback). Measured at 100x18: the
 * bare-`/` menu was 13 rows, and 13 + 3 + 1 + 1 = 18 wiped the user's earlier shell output.
 */
export const SLASH_MENU_RESERVED_ROWS = 6;

/**
 * Rows a menu card may take at this terminal height (`rows - {@link SLASH_MENU_RESERVED_ROWS}`), or
 * `Infinity` when the height is unknown (a test stdout without `rows`): then nothing is capped.
 */
export function slashMenuRowBudget(rows: number | undefined): number {
  return rows !== undefined && Number.isFinite(rows) && rows > 0
    ? Math.max(1, Math.floor(rows) - SLASH_MENU_RESERVED_ROWS)
    : Number.POSITIVE_INFINITY;
}

/** The `↑ N more` / `↓ N more` lines a window of `shown` rows over `total` entries needs. */
export function slashMenuMoreLines(total: number, selected: number, shown: number): number {
  if (shown >= total) {
    return 0;
  }
  const { start, count } = slashMenuWindow(total, selected, Math.max(1, shown));
  return (start > 0 ? 1 : 0) + (start + count < total ? 1 : 0);
}

export interface SlashMenuRowPlanInput {
  readonly total: number;
  readonly selected: number;
  /** Rows the whole card may take ({@link slashMenuRowBudget}). */
  readonly budget: number;
  /** Rows the card always paints: its border, footer, and the tab strip / context line when present. */
  readonly fixedRows: number;
  /** The bare-`/` view's "… N more — keep typing" line is wanted. */
  readonly hiddenLine: boolean;
  /** Rows the full detail card would take (0 when there is none). */
  readonly previewRows: number;
}

export interface SlashMenuRowPlan {
  /** Entry rows to show (the window around the selection); `↑/↓ N more` lines come on top. */
  readonly rows: number;
  readonly hiddenLine: boolean;
  /** Detail-card rows to show: 0 (dropped) or 2 and up (its header and at least one row). */
  readonly previewRows: number;
}

/**
 * Fit the menu into its row budget. A list of {@link SLASH_MENU_MAX} or fewer entries, the kind `1`-`9`
 * pick from, stays whole while it fits, so a digit never picks a row that is not on screen: then the
 * "… N more" line, then the detail card (trimmed, or dropped below two rows). A longer list (or one the
 * room cannot hold) goes in this order: up to three entry rows (with their `↑/↓ N more` lines), the
 * "… N more" line, the detail card, then the rest of the entries up to {@link SLASH_MENU_MAX}. Pure; at a
 * normal height nothing gives way.
 */
export function slashMenuRowPlan(input: SlashMenuRowPlanInput): SlashMenuRowPlan {
  const max = Math.min(input.total, SLASH_MENU_MAX);
  const room = Math.max(0, input.budget - input.fixedRows);
  const cardRows = (space: number): number => input.previewRows > 0 && space >= 2 ? Math.min(input.previewRows, space) : 0;
  if (input.total <= SLASH_MENU_MAX && input.total <= room) {
    const hiddenLine = input.hiddenLine && input.total + 1 <= room;
    return { rows: input.total, hiddenLine, previewRows: cardRows(room - input.total - (hiddenLine ? 1 : 0)) };
  }
  const listRows = (rows: number): number => rows + slashMenuMoreLines(input.total, input.selected, rows);
  // The most rows (≤ cap) that fit `space` with their more-lines; never fewer than one.
  const fit = (cap: number, space: number): number => {
    for (let rows = cap; rows > 1; rows -= 1) {
      if (listRows(rows) <= space) return rows;
    }
    return Math.min(1, max);
  };
  let used = listRows(fit(Math.min(max, 3), room));
  const hiddenLine = input.hiddenLine && used + 1 <= room;
  if (hiddenLine) used += 1;
  const previewRows = cardRows(room - used);
  return { rows: fit(max, room - previewRows - (hiddenLine ? 1 : 0)), hiddenLine, previewRows };
}

/**
 * The filtered entry list, optionally carrying how many commands were held back from a curated view
 * (used by the bare-"/" core tier to render its muted "N more" row).
 */
export interface SlashMenuEntryList extends ReadonlyArray<SlashMenuEntry> {
  readonly hiddenCount?: number;
}

/** How many commands a curated listing held back (0 when the list is complete). */
export function slashMenuHiddenCount(entries: readonly SlashMenuEntry[]): number {
  return (entries as SlashMenuEntryList).hiddenCount ?? 0;
}

/**
 * The commands matching the current input, or `[]` when the menu should be closed. Open only while the
 * user is typing the FIRST token of a slash command (`/mo`, not `/model foo` — once there's a space the
 * command is chosen).
 *
 * Progressive disclosure:
 * - Bare "/" over the real catalog shows ONLY the curated core tier, ranked — everything else stays one
 *   keystroke away (keep typing, or /help all).
 * - Alias stubs are never listed (typing an alias still surfaces its canonical command).
 * - Advanced (operator/diagnostics/release) commands appear only when nothing else matches, or when the
 *   exact name is typed.
 */
export function filterSlashEntries(value: string, entries: readonly SlashMenuEntry[]): SlashMenuEntryList {
  if (!value.startsWith("/") || /\s/.test(value)) {
    return [];
  }
  const token = value.toLowerCase();
  if (token === "/") {
    return bareSlashEntries(entries);
  }
  const query = token.slice(1);
  const scored = entries
    .map((entry, index) => {
      if (entry.isAlias === true) {
        return undefined; // canonical entries match through their aliases list instead
      }
      const name = entry.name.toLowerCase();
      if (name.startsWith(token)) {
        return { entry, score: name === token ? 0 : 1, index };
      }
      if ((entry.aliases ?? []).some((alias) => alias.toLowerCase().startsWith(token))) {
        return { entry, score: 2, index };
      }
      if (query.length >= 3 && slashDiscoverySearchText(entry).includes(query)) {
        return { entry, score: 3, index };
      }
      return undefined;
    })
    .filter((item): item is { readonly entry: SlashMenuEntry; readonly score: number; readonly index: number } => item !== undefined);
  // A name/alias match NARROWS the list to just those commands. Broad intent search (helper metadata,
  // keywords, examples) is only a fallback when nothing matches by name — otherwise typing "/help"
  // would re-open the whole catalog because nearly every command's guidance text mentions "/help".
  // An EXACT name match is stricter still: `/continue` must not also surface `/resume` (alias) or
  // `/handoff` ("continuation" / "someone else can continue it") — the salvage hint is a first-class verb.
  const hasExactNameMatch = scored.some((item) => item.score === 0);
  const hasNameMatch = scored.some((item) => item.score <= 2);
  const matches = (hasExactNameMatch
    ? scored.filter((item) => item.score === 0)
    : hasNameMatch
      ? scored.filter((item) => item.score <= 2)
      : scored)
    .sort((a, b) => a.score - b.score || slashDiscoveryRank(a.entry) - slashDiscoveryRank(b.entry) || a.index - b.index)
    .map((item) => item.entry);
  const visible = matches.filter((entry) =>
    slashDiscoveryVisibility(entry) !== "advanced" || entry.name.toLowerCase() === token
  );
  return visible.length > 0 ? visible : matches;
}

/** The curated bare-"/" view: core tier, ranked, plus the count of commands held back. */
function bareSlashEntries(entries: readonly SlashMenuEntry[]): SlashMenuEntryList {
  if (!slashDiscoveryHasCommandCenter(entries)) {
    // A small local picker (not the real catalog): list it whole, minus alias stubs.
    return entries.filter((entry) => entry.isAlias !== true);
  }
  const byName = new Map(entries.filter((entry) => entry.isAlias !== true).map((entry) => [entry.name.toLowerCase(), entry]));
  const core: SlashMenuEntry[] = [];
  for (const { token, summary } of SLASH_CORE_TIER) {
    const entry = byName.get(token);
    if (entry !== undefined) {
      core.push({ ...entry, summary, coreTier: true });
    }
  }
  if (core.length === 0) {
    return entries.filter((entry) => entry.isAlias !== true);
  }
  const shownNames = new Set(core.map((entry) => entry.name.toLowerCase()));
  const hidden = [...byName.keys()].filter((name) => !shownNames.has(name)).length;
  const list = core as SlashMenuEntry[] & { hiddenCount?: number };
  list.hiddenCount = hidden;
  return list;
}

/**
 * The selected slash command after the first whitespace, used for passive argument help. This is deliberately
 * separate from `filterSlashEntries`: command-name search should close after the space, but the chosen command
 * still needs usage/examples guidance while the user types arguments.
 */
export function activeSlashCommandHint(value: string, entries: readonly SlashMenuEntry[]): SlashMenuEntry | undefined {
  const match = /^(\/[a-z][a-z_-]*)(?:\s+.*)$/i.exec(value);
  if (match === null) {
    return undefined;
  }
  const token = match[1]!.toLowerCase();
  return entries.find((entry) => entry.name.toLowerCase() === token)
    ?? entries.find((entry) => (entry.aliases ?? []).some((alias) => alias.toLowerCase() === token));
}

export interface SlashMenuKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly tab?: boolean;
  readonly shift?: boolean;
  readonly escape?: boolean;
}

export type SlashMenuAction =
  | { readonly kind: "move"; readonly index: number }
  | { readonly kind: "apply"; readonly index: number }
  | { readonly kind: "dismiss" }
  | { readonly kind: "none" };

/**
 * Pure key dispatch for the open slash menu — exported for deterministic tests. `↑/↓` move (clamped),
 * `1`–`9` pick the n-th visible row, `Tab`/`Enter` apply the highlighted row, `Esc` dismisses. Anything
 * else is `none` so the composer falls through to normal text editing. Caller only consults this when
 * the menu is open (`count > 0`).
 */
export function slashMenuAction(ch: string, key: SlashMenuKey, sel: number, count: number): SlashMenuAction {
  if (count <= 0) {
    return { kind: "none" };
  }
  if (key.escape) {
    return { kind: "dismiss" };
  }
  // Digit quick-pick (1-9 → nth row) is only unambiguous when the WHOLE list is visible. Once it scrolls
  // (count > SLASH_MENU_MAX) the visible rows no longer start at index 0, so an absolute 1-9 would pick an
  // off-screen item — fall through to ↑/↓ navigation instead.
  const digit = Number.parseInt(ch, 10);
  if (count <= SLASH_MENU_MAX && Number.isInteger(digit) && digit >= 1 && digit <= Math.min(count, 9)) {
    return { kind: "apply", index: digit - 1 };
  }
  if (key.return || (key.tab && !key.shift)) { // Shift+Tab is reserved for the global permission-mode cycle (W)
    return { kind: "apply", index: Math.min(Math.max(sel, 0), count - 1) };
  }
  if (key.upArrow) {
    return { kind: "move", index: Math.max(0, sel - 1) };
  }
  if (key.downArrow) {
    return { kind: "move", index: Math.min(count - 1, sel + 1) };
  }
  return { kind: "none" };
}

/**
 * Which dropdown this is. The three surfaces share one widget but NOT one key contract, and the
 * footer has to say what the surface actually does:
 * - `command` — the slash catalog. `slashMenuAction` implements 1-9 quick-pick; Enter runs.
 * - `value`   — the argument picker (`/effort <value>`). Also `slashMenuAction`; Enter submits a
 *               CHOSEN value (↑↓ or a digit) and otherwise runs what was typed; Tab fills.
 * - `file`    — the `@`-mention path list. `mention-menu.ts` deliberately OMITS digit quick-pick
 *               (digits are path characters: `@v2`, `@file1.ts`), and Enter inserts a reference
 *               rather than running anything.
 */
export type SlashMenuSurface = "command" | "value" | "file";

export interface SlashMenuProps extends WithTheme {
  readonly entries: readonly SlashMenuEntry[];
  readonly selected: number;
  readonly columns?: number;
  /**
   * Rows the whole card may take. Omitted ⇒ derived from the terminal (`useStdout().stdout.rows`, see
   * {@link slashMenuRowBudget}), so the menu, its rows and its detail card never push the frame to the
   * terminal's height (X01).
   */
  readonly maxRows?: number;
  readonly tabEntries?: readonly SlashMenuEntry[];
  readonly activeCategory?: string;
  readonly contextEntry?: SlashMenuEntry;
  readonly contextLabel?: string;
  readonly surface?: SlashMenuSurface;
}

/**
 * The visible window `[start, start+count)` that keeps the `selected` row on-screen as the list scrolls.
 * Pure + tested. Centers the selection so ↑/↓ scroll the window continuously; clamps at both ends.
 */
export function slashMenuWindow(total: number, selected: number, max: number = SLASH_MENU_MAX): { readonly start: number; readonly count: number } {
  if (total <= max) {
    return { start: 0, count: total };
  }
  const sel = Math.max(0, Math.min(selected, total - 1));
  const start = Math.max(0, Math.min(sel - Math.floor(max / 2), total - max));
  return { start, count: max };
}

/** Usable row width inside the menu's border (1+1) and horizontal padding (1+1). */
export function slashMenuInnerWidth(columns: number | undefined): number {
  return Math.max(20, (columns ?? 80) - 4);
}

/**
 * X30 (PAR-03) — fit a path into `max` cells and keep its last segment, the part that tells the files of one
 * folder apart: `@tests/…/test_case_12.py`, never `@tests/test_cas…` eight times over. The head keeps as
 * much of the start as fits; a name with no room for any folder keeps its end (`…case_12.py`).
 */
export function truncatePathMiddle(path: string, max: number): string {
  if (max <= 0) {
    return "";
  }
  if (path.length <= max) {
    return path;
  }
  const cut = (path.endsWith("/") ? path.slice(0, -1) : path).lastIndexOf("/");
  const base = path.slice(cut + 1);
  if (cut < 0 || base.length + 2 > max) {
    return max <= 1 ? "…" : `…${path.slice(path.length - (max - 1))}`;
  }
  return `${path.slice(0, max - base.length - 2)}…/${base}`;
}

/** Hard one-line truncation with an ellipsis — layout guard for narrow terminals (QA #16). */
export function truncateToWidth(text: string, max: number): string {
  if (max <= 0) {
    return "";
  }
  if (text.length <= max) {
    return text;
  }
  return max <= 1 ? "…" : `${text.slice(0, max - 1)}…`;
}

/**
 * Footer copy per surface, longest first — the renderer picks the first candidate that fits the
 * inner width, so a narrow terminal degrades instead of wrapping.
 *
 * `1-9 jump` is on the command/value footers because those two surfaces really do implement digit
 * quick-pick (`slashMenuAction`) and the rows carry a bare ordinal column that said nothing about
 * itself — an unlabelled control. The file surface neither implements it nor renders it.
 */
function footerCandidatesFor(surface: SlashMenuSurface, hasTabs: boolean, quickPick: boolean): readonly string[] {
  if (surface === "file") {
    return [
      "  ↑↓ choose · ⇥/Enter insert the file · Esc close",
      "  ↑↓ · ⇥/Enter insert · Esc close",
      "  ↑↓ · Enter insert · Esc",
    ];
  }
  // `1-9 jump` is named ONLY when the ordinals are actually on screen and the key actually fires.
  // `slashMenuAction` disables the digit once the list scrolls (count > SLASH_MENU_MAX), which is
  // exactly when the rows stop rendering their ordinal — the bare-"/" core view is the common case:
  // 14 entries, 8 rows shown, no numbers, and a digit is a literal character. Advertising it there
  // reproduces the lie this change removed from the file menu (pressing "3" typed "/3").
  const jump = quickPick ? " · 1-9 jump" : "";
  if (surface === "value") {
    // Enter uses a value the user CHOSE (↑↓, or a digit); on the untouched row 0 it runs what was
    // typed instead — see `resolveSlashArgEnter`. ⇥ fills the highlighted value in without sending.
    return [
      `  ↑↓ + Enter use a value${jump} · ⇥ fill in · Esc close`,
      "  ↑↓ + Enter use · ⇥ fill · Esc close",
      "  ↑↓ Enter · ⇥ fill · Esc",
    ];
  }
  return hasTabs
    ? [
        `  ↑↓ choose${jump} · Enter run · ←→ groups · Esc close · /help all`,
        "  ↑↓ choose · Enter run · ←→ groups · Esc close · /help all",
        "  ↑↓ · Enter · ←→ groups · Esc · /help all",
        "  ↑↓ · Enter run · Esc close",
      ]
    : [
        `  ↑↓ choose${jump} · Enter run · Esc close · /help all`,
        "  ↑↓ choose · Enter run · Esc close · /help all",
        "  ↑↓ · Enter run · Esc close",
      ];
}

/**
 * The vertical slash-command dropdown, rendered just above the input box (transient — never in
 * scrollback). Chrome is intentionally minimal: at most a one-line tab strip above the rows, the rows
 * themselves, an optional compact detail card BELOW the rows, and a single footer line.
 */
export function SlashMenu({ theme, entries, selected, columns, maxRows, tabEntries, activeCategory, contextEntry, contextLabel, surface = "command" }: SlashMenuProps) {
  const { stdout } = useStdout();
  if (entries.length === 0) {
    return null;
  }
  const total = entries.length;
  // QA #16 — narrow terminals: every row is pre-truncated to the inner width so Ink's flex layout
  // never wraps a command name (or its summary) mid-word onto the next line.
  const innerWidth = slashMenuInnerWidth(columns);
  const narrow = innerWidth < 50;
  const selectedEntry = entries[Math.max(0, Math.min(selected, entries.length - 1))];
  const allTabEntries = tabEntries ?? entries;
  const categoryTabs = slashMenuCategoryTabs(allTabEntries, selectedEntry, activeCategory);
  const tabWindow = slashMenuVisibleTabs(categoryTabs, columns);
  const hiddenCount = slashMenuHiddenCount(entries);
  // The ordinal is a CONTROL, not decoration: `slashMenuAction` maps 1-9 onto these rows, but only
  // while the WHOLE list is visible — once it scrolls, an absolute digit would pick an off-screen
  // row, so the action falls through to text. The `@`-file list routes through `mention-menu.ts`,
  // which has no digit branch at all (digits are path characters). One flag drives both the ordinal
  // column and the footer that names it, so the two can never disagree with the key handler.
  const quickPickEnabled = surface !== "file" && total <= SLASH_MENU_MAX;
  const coreView = entries.some((entry) => entry.coreTier === true);
  const showCard = contextEntry === undefined
    && !coreView
    && selectedEntry !== undefined
    && isSlashCommandEntry(selectedEntry);
  const selectedPreview = showCard ? buildSlashCommandPreview(selectedEntry!) : undefined;
  // X01 (ROB-04) — the whole card fits the terminal: entries scroll inside it (`↑/↓ N more`), and the
  // detail card and the "… N more" line give way first. Border 2 + footer 1, plus the context and tab lines.
  const plan = slashMenuRowPlan({
    total,
    selected,
    budget: maxRows ?? slashMenuRowBudget(stdout?.rows),
    fixedRows: 3 + (contextEntry !== undefined ? 1 : 0) + (tabWindow.tabs.length > 0 ? 1 : 0),
    hiddenLine: hiddenCount > 0,
    previewRows: selectedPreview !== undefined ? slashCommandPreviewPanelRows(selectedPreview) : 0
  });
  const { start, count } = slashMenuWindow(total, selected, plan.rows);
  const shown = entries.slice(start, start + count);
  const above = start;
  const below = total - (start + shown.length);
  // X30 (PAR-03) — a file row takes the whole inner width (paths cut in the middle, the file name kept); a
  // command name keeps its short column. Only a row that has a summary (`dir`) reserves room for one.
  const fileRows = surface === "file";
  const summaryCells = fileRows ? Math.max(0, ...shown.map((e) => (e.summary.length > 0 ? e.summary.length + 2 : 0))) : 0;
  const longestName = Math.max(...shown.map((e) => e.name.length));
  const nameWidth = fileRows
    ? Math.max(1, Math.min(longestName, innerWidth - 2 - summaryCells))
    : Math.min(narrow ? 12 : 16, longestName);
  // QA #16 — the footer degrades gracefully instead of wrapping: full → terse → minimal.
  // The verb has to match the surface. The `@`-file list rendered "Enter run · /help all": nothing
  // runs (Enter inserts a path) and `/help all` browses SLASH COMMANDS, which is not what the list
  // in front of the user contains.
  const footerCandidates = footerCandidatesFor(surface, categoryTabs.length > 0, quickPickEnabled);
  const footer = footerCandidates.find((candidate) => candidate.length <= innerWidth)
    ?? footerCandidates[footerCandidates.length - 1]!;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      paddingX={1}
      {...(columns !== undefined ? { width: columns } : {})}
    >
      {contextEntry !== undefined ? (
        <Box>
          <Text color={theme.accentBright}>{"choose "}</Text>
          <Text bold color={theme.text}>{contextEntry.name}</Text>
          <Text color={theme.muted}>{` value — ${contextEntry.summary}`}</Text>
        </Box>
      ) : null}
      {tabWindow.tabs.length > 0 ? (
        <Box>
          {tabWindow.leftHidden > 0 ? <Text color={theme.dim}>{`‹${tabWindow.leftHidden} `}</Text> : null}
          {tabWindow.tabs.map((tab, index) => (
            <Text key={tab.id} color={tab.active ? theme.accentBright : theme.muted} bold={tab.active}>
              {`${index > 0 ? "  " : ""}${tab.active ? `[${tab.label} ${tab.count}]` : `${tab.label} ${tab.count}`}`}
            </Text>
          ))}
          {tabWindow.rightHidden > 0 ? <Text color={theme.dim}>{` ${tabWindow.rightHidden}›`}</Text> : null}
        </Box>
      ) : null}
      {above > 0 ? <Text color={theme.dim}>{`  ↑ ${above} more`}</Text> : null}
      {shown.map((entry, i) => {
        const active = start + i === selected;
        const quickPick = quickPickEnabled ? start + i + 1 : undefined;
        const name = fileRows
          ? truncatePathMiddle(entry.name, nameWidth).padEnd(nameWidth)
          : entry.name.length > nameWidth ? entry.name.slice(0, nameWidth - 1) + "…" : entry.name.padEnd(nameWidth);
        // Budget the one-line summary against what remains of the row; never let it wrap.
        const used = 2 + nameWidth + (quickPick !== undefined ? 2 + String(quickPick).length : 0) + 2;
        const summary = truncateToWidth(entry.summary, innerWidth - used);
        return (
          <Box key={entry.name}>
            <Text wrap="truncate" color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
            <Text wrap="truncate" bold={active} color={active ? theme.accent : theme.text}>{name}</Text>
            {quickPick !== undefined ? <Text wrap="truncate" color={theme.dim}>{`  ${quickPick}`}</Text> : null}
            {summary.length > 0 ? <Text wrap="truncate" color={theme.muted}>{`  ${summary}`}</Text> : null}
          </Box>
        );
      })}
      {below > 0 ? <Text color={theme.dim}>{`  ↓ ${below} more`}</Text> : null}
      {plan.hiddenLine ? (
        <Text wrap="truncate" color={theme.dim}>{narrow
          ? `  … ${hiddenCount} more — /help all`
          : `  … ${hiddenCount} more — keep typing to search, or /help all`}</Text>
      ) : null}
      {selectedPreview !== undefined && plan.previewRows > 0 ? (
        // `showSummary={false}` — the highlighted row directly above already prints this summary;
        // repeating it here truncated at a different column was one line of pure duplication on
        // every menu frame.
        <SlashCommandPreviewPanel theme={theme} preview={selectedPreview} label="learn" showSummary={false} maxRows={plan.previewRows} {...(columns !== undefined ? { columns } : {})} />
      ) : null}
      <Text color={theme.dim}>{footer}</Text>
    </Box>
  );
}

export interface SlashCommandHintProps extends WithTheme {
  readonly entry: SlashMenuEntry;
  readonly columns?: number;
}

export function SlashCommandHint({ theme, entry, columns }: SlashCommandHintProps) {
  const { stdout } = useStdout();
  const preview = buildSlashCommandPreview(entry);
  // X01 — the args card fits the terminal too: its border takes 2 of the menu budget, its rows the rest.
  const panelRows = slashMenuRowBudget(stdout?.rows) - 2;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.dim}
      backgroundColor={theme.panel}
      paddingX={1}
      {...(columns !== undefined ? { width: columns } : {})}
    >
      <SlashCommandPreviewPanel
        theme={theme}
        preview={preview}
        label="args"
        suffix="— keep typing values; Enter sends"
        {...(Number.isFinite(panelRows) ? { maxRows: Math.max(1, panelRows) } : {})}
        {...(columns !== undefined ? { columns } : {})}
      />
    </Box>
  );
}

export interface SlashNoMatchesHintProps extends WithTheme {
  readonly token: string;
  readonly suggestions?: readonly SlashMenuEntry[];
  readonly selected?: number;
  readonly columns?: number;
}

/**
 * The did-you-mean card for an unknown slash command. Deliberately light: one "no command" line, up to
 * three suggestions, one footer. No preview card, no legend — recovery should weigh less than the typo.
 */
export function SlashNoMatchesHint({ theme, token, suggestions = [], selected = 0, columns }: SlashNoMatchesHintProps) {
  const suggestionIndex = Math.max(0, Math.min(selected, suggestions.length - 1));
  const nameWidth = suggestions.length > 0 ? Math.min(16, Math.max(...suggestions.map((entry) => entry.name.length))) : 0;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.dim}
      backgroundColor={theme.panel}
      paddingX={1}
      {...(columns !== undefined ? { width: columns } : {})}
    >
      <Box>
        <Text color={theme.accentBright}>{"No command "}</Text>
        <Text bold color={theme.text}>{token}</Text>
        {suggestions.length > 0 ? <Text color={theme.muted}>{" — did you mean:"}</Text> : null}
      </Box>
      {suggestions.map((entry, index) => {
        const active = index === suggestionIndex;
        return (
          <Box key={entry.name}>
            <Text color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
            <Text bold={active} color={active ? theme.accent : theme.text}>{entry.name.padEnd(nameWidth)}</Text>
            <Text color={theme.muted}>{`  ${entry.summary}`}</Text>
          </Box>
        );
      })}
      {/* GATE-TUI-001..004 — this line said `Enter accept` while Enter silently replaced the typed
          token with the highlighted suggestion, in argument mode. Enter now RUNS what was typed
          (the registry answers it, or says honestly why it cannot); ⇥ and 1-9 apply a suggestion. */}
      <Text color={theme.dim}>{suggestions.length > 0
        ? "  ⏎ run typed · ⇥ use suggestion · Esc dismiss · /help to browse"
        : "  ⏎ run typed · ⌫ edit the typo · /help to browse"}</Text>
    </Box>
  );
}

export interface SlashMenuCategoryTab {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly active: boolean;
}

export function slashMenuEntryCategory(entry: SlashMenuEntry): string {
  return entry.category ?? "native";
}

/**
 * The ONE tab id for an entry — the shared 7-group taxonomy (+ "More"). The curated core view collapses
 * to a single "core" tab so the bare-"/" list renders whole, without a tab strip.
 */
export function slashMenuEntryTabId(entry: SlashMenuEntry, entries: readonly SlashMenuEntry[]): string {
  void entries;
  if (entry.coreTier === true) {
    return "core";
  }
  return slashDiscoveryMenuGroup(entry);
}

export function slashMenuCategoryIds(entries: readonly SlashMenuEntry[]): readonly string[] {
  return [...new Set(entries.map((entry) => slashMenuEntryTabId(entry, entries)))]
    .sort((a, b) => tabOrder(a) - tabOrder(b) || labelForTab(a).localeCompare(labelForTab(b)));
}

export function slashMenuNextCategory(
  entries: readonly SlashMenuEntry[],
  currentCategory: string | undefined,
  direction: 1 | -1,
): string | undefined {
  const ids = slashMenuCategoryIds(entries);
  if (ids.length === 0) {
    return undefined;
  }
  const currentIndex = currentCategory !== undefined ? ids.indexOf(currentCategory) : -1;
  const index = currentIndex === -1
    ? (direction === 1 ? 0 : ids.length - 1)
    : (currentIndex + direction + ids.length) % ids.length;
  return ids[index];
}

export function slashMenuCategoryTabs(
  entries: readonly SlashMenuEntry[],
  selected: SlashMenuEntry | undefined,
  activeCategory?: string,
): readonly SlashMenuCategoryTab[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const id = slashMenuEntryTabId(entry, entries);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  if (counts.size <= 1) {
    return [];
  }
  const activeId = activeCategory ?? (selected !== undefined ? slashMenuEntryTabId(selected, entries) : "basics");
  return [...counts.entries()]
    .sort((a, b) => tabOrder(a[0]) - tabOrder(b[0]) || labelForTab(a[0]).localeCompare(labelForTab(b[0])))
    .map(([id, count]) => ({ id, label: labelForTab(id), count, active: id === activeId }));
}

export interface SlashMenuTabWindow {
  readonly tabs: readonly SlashMenuCategoryTab[];
  readonly leftHidden: number;
  readonly rightHidden: number;
}

/**
 * Cap the rendered tab strip to the terminal width: the active tab stays visible, neighbors fill the
 * remaining budget, and clipped sides render as "‹N … N›" overflow markers. Pure + tested at 80/100 cols
 * — this is the fix for the garbled full-width tab strip.
 */
export function slashMenuVisibleTabs(tabs: readonly SlashMenuCategoryTab[], columns?: number): SlashMenuTabWindow {
  if (tabs.length === 0) {
    return { tabs, leftHidden: 0, rightHidden: 0 };
  }
  const markerBudget = 8; // "‹N " + " N›"
  const budget = Math.max(20, (columns ?? 80) - 6 - markerBudget);
  const width = (tab: SlashMenuCategoryTab): number => tab.label.length + String(tab.count).length + (tab.active ? 3 : 1) + 2;
  const activeIndex = Math.max(0, tabs.findIndex((tab) => tab.active));
  let lo = activeIndex;
  let hi = activeIndex;
  let used = width(tabs[activeIndex]!);
  // Expand alternately right then left while the next tab still fits.
  for (;;) {
    const nextRight = hi + 1 < tabs.length ? width(tabs[hi + 1]!) : undefined;
    const nextLeft = lo - 1 >= 0 ? width(tabs[lo - 1]!) : undefined;
    if (nextRight !== undefined && used + nextRight <= budget) {
      hi += 1;
      used += nextRight;
      continue;
    }
    if (nextLeft !== undefined && used + nextLeft <= budget) {
      lo -= 1;
      used += nextLeft;
      continue;
    }
    break;
  }
  return {
    tabs: tabs.slice(lo, hi + 1),
    leftHidden: lo,
    rightHidden: tabs.length - 1 - hi,
  };
}

/** Kept for compatibility with the command palette; the slash menu no longer renders flow guides. */
export function slashMenuActiveFlowGuide(
  entries: readonly SlashMenuEntry[],
  selected: SlashMenuEntry | undefined,
  activeCategory?: string,
): SlashDiscoveryFlowGuide | undefined {
  const activeId = activeCategory ?? (selected !== undefined ? slashMenuEntryTabId(selected, entries) : undefined);
  if (activeId === undefined || !activeId.startsWith("flow:")) {
    return undefined;
  }
  return slashDiscoveryFlowGuide(activeId, entries);
}

export function slashMenuNoMatchSuggestions(
  token: string,
  entries: readonly SlashMenuEntry[],
): readonly SlashMenuEntry[] {
  return slashDiscoverySuggestions(token, entries.filter((entry) => entry.isAlias !== true), 3);
}

function isSlashCommandEntry(entry: SlashMenuEntry): boolean {
  return entry.name.startsWith("/");
}

function tabOrder(id: string): number {
  if (id === "core") {
    return -1;
  }
  return slashMenuGroupOrder(id);
}

function labelForTab(id: string): string {
  if (id === "core") {
    return "Essentials";
  }
  return slashMenuGroupLabel(id);
}

export type SlashMenuDetailRow = SlashCommandPreviewRow;

export function slashMenuDetailRows(entry: SlashMenuEntry): readonly SlashMenuDetailRow[] {
  return buildSlashCommandPreview(entry).rows;
}
