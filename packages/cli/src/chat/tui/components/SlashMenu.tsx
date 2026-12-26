import { useOverTheChat } from "../use-over-the-chat.js";
import { Box, Text, useStdout } from "ink";
import {
  slashDiscoveryHasCommandCenter,
  slashDiscoveryRank,
  slashDiscoverySearchText,
  slashDiscoverySuggestions,
  slashDiscoveryVisibility,
} from "../slash-discovery.js";
import { SLASH_MENU_TABS, slashMenuOffers, slashMenuOrder, slashMenuPlace, slashMenuText } from "../slash-menu-words.js";
import { buildSlashCommandPreview, slashCommandArgumentHint, type SlashCommandPreviewRow } from "../slash-command-preview.js";
import { SlashCommandPreviewPanel, slashCommandPreviewPanelRows } from "./SlashCommandPreviewPanel.js";
import { fuzzyMatch, prefixPositions, recencyOf } from "../slash-fuzzy.js";
import { SLASH_LISTED_AFTER_1_9_0, SLASH_NAMES_THAT_RAN_ANOTHER } from "../slash-newer-commands.js";
import { slashArgChoices } from "../slash-args.js";
import { cellWidth, cutToCells, headOf, padToCells, tailOf } from "../../cell-width.js";
import type { TuiTheme } from "../theme.js";
import type { WithTheme } from "../types.js";
import { resolveOmegaLocale } from "../../locale.js";
import type { ReactNode } from "react";

/** A slash command as shown in the menu. */
export interface SlashMenuEntry {
  readonly name: string;
  readonly summary: string;
  /** The one plain sentence the menu says about a built-in, in place of the longer `summary`. */
  readonly menuText?: string;
  readonly source?: "builtin" | "project" | "own";
  /** The row `/omega:pr` is found by `/pr` too. */
  readonly builtinName?: string;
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
  /** Indices into `name` of the characters the query matched — highlighted in the row. */
  readonly matchPositions?: readonly number[];
  /** How the query matched this row; decides what Enter may do with it (see `slash-menu-enter.ts`). */
  readonly matchKind?: SlashMatchKind;
  /** Listed first on bare "/" because the user ran it recently. */
  readonly recent?: boolean;
  /** A value row whose list contains digits (`gpt-5`): digits are typed, so the 1-9 quick-pick is off. */
  readonly digitsOff?: boolean;
}

/**
 * How a typed query matched a command:
 * - `exact` — the name itself; `prefix` — the name starts with it; `alias` — an alias starts with it;
 * - `fuzzy` — its letters appear in order from a word start (`/mdl` → `/model`, `/cr` → `/code-review`);
 * - `semantic` — only the command's description, keywords or examples mention it (`/server` → `/mcp`): Enter runs
 *   what was typed.
 * Bare "/" rows are `browse`.
 */
export type SlashMatchKind = "exact" | "prefix" | "alias" | "fuzzy" | "semantic" | "browse";

/** Options for {@link filterSlashEntries}. */
export interface SlashFilterOptions {
  /** Recent use per command token (`slashRecency` over the composer history). Empty ⇒ the catalog order. */
  readonly recency?: ReadonlyMap<string, number>;
  /** Optional locale override for deterministic hosts and tests; otherwise the process locale is used. */
  readonly locale?: string;
}

/** Max rows shown at once; extra matches collapse into a "… N more" hint. */
export const SLASH_MENU_MAX = 8;

/**
 * The one height (border included) the slash cards hold while a `/` line is being picked: the command
 * menu, the value list and the did-you-mean card. Room for the tabs, ten commands and the line that counts the
 * rest, or for an eight-row list with its detail card; capped by {@link slashMenuRowBudget} on short terminals. A fixed height is
 * what keeps the composer from jumping up and down as each keystroke narrows the list.
 */
export const SLASH_PANEL_ROWS = 14;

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
  /** Rows the card always paints: its border, and the footer, the tab strip and the context line when present. */
  readonly fixedRows: number;
  /** Rows the full detail card would take (0 when there is none). */
  readonly previewRows: number;
  /** Most entry rows to show at once. Default {@link SLASH_MENU_MAX}. */
  readonly listCap?: number;
}

export interface SlashMenuRowPlan {
  /** Entry rows to show (the window around the selection); `↑/↓ N more` lines come on top. */
  readonly rows: number;
  /** Detail-card rows to show: 0 (dropped) or 2 and up (its header and at least one row). */
  readonly previewRows: number;
}

/**
 * Fit the menu into its row budget. A list of {@link SLASH_MENU_MAX} or fewer entries, the kind `1`-`9`
 * pick from, stays whole while it fits, so a digit never picks a row that is not on screen; the detail card
 * is trimmed, or dropped below two rows. A longer list (or one the room cannot hold) goes in this order: up to
 * three entry rows (with their `↑/↓ N more` lines), the detail card, then the rest of the entries up to
 * {@link SLASH_MENU_MAX}. Pure; at a normal height nothing gives way.
 */
export function slashMenuRowPlan(input: SlashMenuRowPlanInput): SlashMenuRowPlan {
  const cap = Math.max(SLASH_MENU_MAX, input.listCap ?? SLASH_MENU_MAX);
  const max = Math.min(input.total, cap);
  const room = Math.max(0, input.budget - input.fixedRows);
  const cardRows = (space: number): number => input.previewRows > 0 && space >= 2 ? Math.min(input.previewRows, space) : 0;
  if (input.total <= cap && input.total <= room) {
    return { rows: input.total, previewRows: cardRows(room - input.total) };
  }
  const listRows = (rows: number): number => rows + slashMenuMoreLines(input.total, input.selected, rows);
  // The most rows (≤ cap) that fit `space` with their more-lines; never fewer than one.
  const fit = (cap: number, space: number): number => {
    for (let rows = cap; rows > 1; rows -= 1) {
      if (listRows(rows) <= space) return rows;
    }
    return Math.min(1, max);
  };
  const previewRows = cardRows(room - listRows(fit(Math.min(max, 3), room)));
  return { rows: fit(max, room - previewRows), previewRows };
}

/**
 * The commands matching the current input, or `[]` when the menu should be closed. Open only while the
 * user is typing the FIRST token of a slash command (`/mo`, not `/model foo` — once there's a space the
 * command is chosen).
 *
 * - Bare "/" lists every command a person can use now: the ones they ran last, then the everyday ones, then the rest
 *   by name ({@link slashMenuOrder}).
 * - Alias stubs are never listed (typing an alias still surfaces its canonical command).
 * - A typed word searches every command. Those whose NAME it fits come first; behind them those whose sentence has a
 *   word that starts with it; advanced (operator/diagnostics/release) commands stand last.
 *
 * Matching, strongest first: the exact name; names that start with the query; aliases that start with it;
 * then — only when none of those match — names whose letters it hits in order from a word start (`/mdl` →
 * `/model`, `/cr` → `/code-review`), followed by commands whose description or keywords mention it. Within
 * a tier, recent use breaks ties before the catalog's own rank, so an empty history keeps today's order.
 * Every row carries the positions the query matched in its name, for highlighting.
 */
export function filterSlashEntries(
  value: string,
  entries: readonly SlashMenuEntry[],
  options: SlashFilterOptions = {},
): readonly SlashMenuEntry[] {
  if (!value.startsWith("/") || /\s/.test(value)) {
    return [];
  }
  const token = value.toLowerCase();
  if (token === "/") {
    return bareSlashEntries(entries, options.recency);
  }
  const query = token.slice(1);
  interface Scored {
    readonly entry: SlashMenuEntry;
    /** 0 exact · 1 prefix · 2 alias · 3 fuzzy · 4 semantic */
    readonly tier: number;
    readonly fuzzy: number;
    readonly recency: number;
    readonly index: number;
  }
  const scored: Scored[] = [];
  entries.forEach((entry, index) => {
    if (entry.isAlias === true) {
      return; // canonical entries match through their aliases list instead
    }
    const name = (token.startsWith("/omega") ? entry.name : entry.builtinName ?? entry.name).toLowerCase();
    const shift = entry.name.length - name.length;
    const recency = recencyOf(options.recency, entry);
    const push = (tier: number, matchKind: SlashMatchKind, matchPositions: readonly number[], fuzzy = 0): void => {
      scored.push({ entry: { ...entry, matchKind, matchPositions }, tier, fuzzy, recency, index });
    };
    if (name.startsWith(token)) {
      push(name === token ? 0 : 1, name === token ? "exact" : "prefix", prefixPositions(query.length, 1 + shift));
      return;
    }
    if ((entry.aliases ?? []).some((alias) => alias.toLowerCase().startsWith(token))) {
      push(2, "alias", []);
      return;
    }
    const byName = name.startsWith("/") ? fuzzyMatch(query, name.slice(1)) : undefined;
    if (byName !== undefined) {
      push(3, "fuzzy", byName.positions.map((position) => position + 1 + shift), byName.score);
      return;
    }
    const byAlias = (entry.aliases ?? [])
      .map((alias) => (alias.startsWith("/") ? fuzzyMatch(query, alias.slice(1).toLowerCase()) : undefined))
      .filter((match): match is NonNullable<typeof match> => match !== undefined)
      .sort((a, b) => b.score - a.score)[0];
    if (byAlias !== undefined) {
      // A match through an alias ranks a little below the same match on the name.
      push(3, "fuzzy", [], byAlias.score - 8);
      return;
    }
    if (query.length >= 3 && slashDiscoverySearchText(entry).includes(query)) {
      push(4, "semantic", []);
    }
  });
  // A name/alias match NARROWS the list to those commands (their sentences aside). Fuzzy letters and broad intent search
  // (helper metadata, keywords, examples) are only a fallback when nothing matches by name — otherwise
  // typing "/help" would re-open the whole catalog because nearly every command's guidance text mentions
  // "/help". An EXACT name match is stricter still: `/continue` must not also surface `/resume` (alias) or
  // `/handoff` ("continuation" / "someone else can continue it") — the salvage hint is a first-class verb.
  const hasExactNameMatch = scored.some((item) => item.tier === 0);
  const hasNameMatch = scored.some((item) => item.tier <= 2);
  const own = scored.some((item) => item.tier === 0 && item.entry.source === "own");
  const ranBefore = own ? undefined : SLASH_NAMES_THAT_RAN_ANOTHER.get(token);
  // Letters that fit an older command keep running it: a newer one stands behind, however well it fits.
  const age = (item: Scored): number =>
    item.tier === 0
      ? own && item.entry.source !== "own" ? 1 : 0
      : (item.tier === 4 ? 3 : 1) + (SLASH_LISTED_AFTER_1_9_0.has(item.entry.builtinName ?? item.entry.name) ? 1 : 0);
  const matches = (hasExactNameMatch
    ? scored.filter((item) => item.tier === 0 || item.entry.name === ranBefore)
    : hasNameMatch
      ? scored.filter((item) => item.tier <= 2)
      : scored)
    .sort((a, b) =>
      age(a) - age(b)
      || a.tier - b.tier
      || b.fuzzy - a.fuzzy
      || b.recency - a.recency
      || slashDiscoveryRank(a.entry) - slashDiscoveryRank(b.entry)
      || a.index - b.index)
    .map((item) => item.entry);
  const locale = options.locale ?? resolveOmegaLocale();
  const byName = new Set(matches.map((entry) => entry.name));
  const bySentence = entries
    .filter((entry) => entry.isAlias !== true && !byName.has(entry.name) && saysWord(slashMenuText(entry, locale), query))
    .sort((a, b) => slashDiscoveryRank(a) - slashDiscoveryRank(b))
    .map((entry): SlashMenuEntry => ({ ...entry, matchKind: "semantic", matchPositions: [] }));
  const listed = (entry: SlashMenuEntry): boolean =>
    slashDiscoveryVisibility(entry) !== "advanced" || (entry.builtinName ?? entry.name).toLowerCase() === token;
  const named = matches.filter(listed);
  const found = [...(named.length > 0 ? named : matches), ...bySentence.filter(listed)];
  return [...found, ...[...matches, ...bySentence].filter((entry) => !found.includes(entry))];
}

/** Whether a word of the sentence starts with what was typed. Fewer than three letters start too many words. */
function saysWord(sentence: string, query: string): boolean {
  return query.length >= 3 && sentence.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(query));
}

/** How many recently used commands bare "/" lists first. */
export const SLASH_MENU_RECENT_MAX = 3;

/**
 * What a bare "/" lists: every command a person can use now, the up to {@link SLASH_MENU_RECENT_MAX} they ran last
 * first. Every row is a browse row, so Enter fills it in until the arrows choose it.
 */
function bareSlashEntries(entries: readonly SlashMenuEntry[], recency?: ReadonlyMap<string, number>): readonly SlashMenuEntry[] {
  const canonical = entries.filter((entry) => entry.isAlias !== true);
  if (!slashDiscoveryHasCommandCenter(entries)) {
    return canonical; // a small local picker, not the real catalog
  }
  const rows = slashMenuOrder(canonical.filter(slashMenuOffers))
    .map((entry): SlashMenuEntry => ({ ...entry, matchKind: "browse", matchPositions: [] }));
  const recent = rows
    .map((entry) => ({ entry, weight: recencyOf(recency, entry) }))
    .filter((item) => item.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, SLASH_MENU_RECENT_MAX)
    .map((item) => item.entry);
  return [...recent.map((entry) => ({ ...entry, recent: true })), ...rows.filter((entry) => !recent.includes(entry))];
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
  return withTypedHint(value.slice(token.length), entries.find((entry) => entry.name.toLowerCase() === token)
    ?? entries.find((entry) => (entry.aliases ?? []).some((alias) => alias.toLowerCase() === token)));
}

export interface SlashMenuKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly tab?: boolean;
  readonly shift?: boolean; readonly meta?: boolean;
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
export function slashMenuAction(
  ch: string,
  key: SlashMenuKey,
  sel: number,
  count: number,
  options: { readonly digits?: boolean } = {},
): SlashMenuAction {
  if (count <= 0) {
    return { kind: "none" };
  }
  if (key.escape) {
    return { kind: "dismiss" };
  }
  // Digit quick-pick (1-9 → nth row) is only unambiguous when the WHOLE list is visible. Once it scrolls
  // (count > SLASH_MENU_MAX) the visible rows no longer start at index 0, so an absolute 1-9 would pick an
  // off-screen item — fall through to ↑/↓ navigation instead. `digits: false` turns it off where a digit
  // is part of what is being typed (model ids such as `gpt-5`).
  const digit = /^\d$/.test(ch) ? Number.parseInt(ch, 10) : Number.NaN;
  if (options.digits !== false && count <= SLASH_MENU_MAX && Number.isInteger(digit) && digit >= 1 && digit <= Math.min(count, 9)) {
    return { kind: "apply", index: digit - 1 };
  }
  if ((key.return && !key.shift && !key.meta) || (key.tab && !key.shift)) { // Shift/Alt+Enter inserts newline; Shift+Tab cycles permission mode (W)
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
 * - `command` — the slash catalog. No footer: the composer's hint line under the draft names the keys, and what
 *               Enter does on the highlighted row.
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
  /**
   * Hold the card at exactly this many rows (border included), padding below the list when it has fewer.
   * The composer passes one height for every slash card it shows while a `/` line is being typed, so the
   * box does not grow and shrink under the user's eyes as the matches narrow. Omitted ⇒ the card takes
   * what its content needs, as before.
   */
  readonly lockedRows?: number;
  /** Whether ←/→ switch the tabs here; only then is the tab strip drawn. Default true. */
  readonly groupKeys?: boolean;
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
  if (cellWidth(path) <= max) {
    return path;
  }
  const cut = (path.endsWith("/") ? path.slice(0, -1) : path).lastIndexOf("/");
  const base = path.slice(cut + 1);
  if (cut < 0 || cellWidth(base) + 2 > max) {
    return `…${tailOf(path, max - 1)}`;
  }
  return `${headOf(path, max - cellWidth(base) - 2)}…/${base}`;
}

/** Hard one-line truncation with an ellipsis — layout guard for narrow terminals (QA #16). */
export function truncateToWidth(text: string, max: number): string {
  return cutToCells(text, max);
}

/**
 * The line under the draft while the command menu is open, the one place that names its keys. The longest form that
 * fits: a narrow terminal drops a key, never the end of the name that Enter runs or fills in.
 */
export function slashMenuKeyLine(enterHint: string, keys: { readonly tabs: boolean; readonly digits: boolean }, columns?: number): string {
  const tabs = keys.tabs ? " · ←/→ tabs" : "";
  const last = `${enterHint} · esc dismiss`;
  const forms = [
    `↑/↓ select${tabs}${keys.digits ? " · 1-9 pick" : ""} · ⇥ complete · ${last}`,
    `↑/↓ select${tabs} · ⇥ complete · ${last}`,
    `↑/↓${tabs} · ⇥ complete · ${last}`,
    `↑/↓${tabs} · ${last}`,
  ];
  return forms.find((form) => columns === undefined || form.length <= columns) ?? last;
}

/**
 * Footer copy of the file and the value list, longest first — the renderer picks the first candidate that fits the
 * inner width, so a narrow terminal degrades instead of wrapping.
 *
 * `1-9 jump` is named ONLY when the ordinals are on screen and the key fires: `slashMenuAction` turns the digit off
 * once the list scrolls (count > SLASH_MENU_MAX), and the file list never had it.
 */
function footerCandidatesFor(surface: "value" | "file", quickPick: boolean): readonly string[] {
  if (surface === "file") {
    return [
      "  ↑↓ choose · ⇥/Enter insert the file · Esc close",
      "  ↑↓ · ⇥/Enter insert · Esc close",
      "  ↑↓ · Enter insert · Esc",
    ];
  }
  // Enter uses a value the user CHOSE (↑↓, or a digit); on the untouched row 0 it runs what was
  // typed instead — see `resolveSlashArgEnter`. ⇥ fills the highlighted value in without sending.
  return [
    `  ↑↓ + Enter use a value${quickPick ? " · 1-9 jump" : ""} · ⇥ fill in · Esc close`,
    "  ↑↓ + Enter use · ⇥ fill · Esc close",
    "  ↑↓ Enter · ⇥ fill · Esc",
  ];
}

/**
 * The vertical slash-command dropdown, rendered just above the input box (transient — never in
 * scrollback). Chrome is intentionally minimal: at most a one-line tab strip above the rows, the rows
 * themselves, and once something is typed a compact detail card BELOW the rows.
 */
export function SlashMenu({ theme, entries, selected, columns, maxRows, tabEntries, activeCategory, contextEntry, contextLabel, surface = "command", lockedRows, groupKeys = true }: SlashMenuProps) {
  const { stdout } = useStdout();
  useOverTheChat(entries.length > 0);
  if (entries.length === 0) {
    return null;
  }
  const total = entries.length;
  // QA #16 — narrow terminals: every row is pre-truncated to the inner width so Ink's flex layout
  // never wraps a command name (or its summary) mid-word onto the next line.
  const innerWidth = slashMenuInnerWidth(columns);
  const narrow = innerWidth < 50;
  const selectedEntry = entries[Math.max(0, Math.min(selected, entries.length - 1))];
  const terminalBudget = maxRows ?? slashMenuRowBudget(stdout?.rows);
  const budget = lockedRows !== undefined ? Math.min(terminalBudget, lockedRows) : terminalBudget;
  const contextShown = contextEntry !== undefined && budget >= 5;
  const tabs = groupKeys && surface === "command" && slashMenuStripFits(terminalBudget, lockedRows)
    ? slashMenuCategoryTabs(tabEntries ?? entries, activeCategory)
    : [];
  // The ordinal is a CONTROL, not decoration: `slashMenuAction` maps 1-9 onto these rows, but only
  // while the WHOLE list is visible — once it scrolls, an absolute digit would pick an off-screen
  // row, so the action falls through to text. The `@`-file list routes through `mention-menu.ts`,
  // which has no digit branch at all (digits are path characters). The value list's footer and the composer's
  // hint line name the digits by the same rule.
  const quickPickEnabled = surface !== "file" && total <= SLASH_MENU_MAX && !entries.some((entry) => entry.digitsOff === true);
  // Browsing before anything is typed: each row is a name and its sentence, with no argument hints and no card.
  const browsing = selectedEntry?.matchKind === "browse";
  const showCard = contextEntry === undefined
    && !browsing
    && selectedEntry !== undefined
    && isSlashCommandEntry(selectedEntry);
  const selectedPreview = showCard ? buildSlashCommandPreview(selectedEntry!) : undefined;
  // X01 (ROB-04) — the whole card fits the terminal: entries scroll inside it (`↑/↓ N more`), and the detail card
  // gives way first. The border takes 2 rows, the footer, the context line and the tabs one each.
  const fixedRows = 2 + (surface === "command" ? 0 : 1) + (contextShown ? 1 : 0) + (tabs.length > 0 ? 1 : 0);
  const plan = slashMenuRowPlan({
    total,
    selected,
    budget,
    fixedRows,
    previewRows: selectedPreview !== undefined ? slashCommandPreviewPanelRows(selectedPreview) : 0,
    // A held height with no detail card (the bare-"/" view) fills with rows rather than blank space.
    ...(lockedRows !== undefined && selectedPreview === undefined ? { listCap: Number.POSITIVE_INFINITY } : {})
  });
  const { start, count } = slashMenuWindow(total, selected, plan.rows);
  const shown = entries.slice(start, start + count);
  // One entry always stays. Where the border, that entry and the footer leave no row for a more-line, it is not
  // drawn: Ink would print it over the entry.
  const spare = budget - fixedRows - shown.length - plan.previewRows;
  const below = spare >= 1 ? total - (start + shown.length) : 0;
  const above = spare >= (below > 0 ? 2 : 1) ? start : 0;
  // X30 (PAR-03) — a file row takes the whole inner width (paths cut in the middle, the file name kept); a
  // command name keeps its short column. Only a row that has a summary (`dir`) reserves room for one.
  const fileRows = surface === "file";
  const summaryCells = fileRows ? Math.max(0, ...shown.map((e) => (e.summary.length > 0 ? cellWidth(e.summary) + 2 : 0))) : 0;
  // While browsing on a wide terminal the sentences keep one column for the whole list, so they do not jump sideways
  // as it scrolls; every name is shown whole, because it is what a person types.
  const longestName = Math.max(...(browsing && innerWidth >= 70 ? entries : shown).map((e) => cellWidth(e.name)));
  const nameWidth = fileRows
    ? Math.max(1, Math.min(longestName, innerWidth - 2 - summaryCells))
    : Math.min(surface === "value" ? Math.max(narrow ? 12 : 16, Math.floor(innerWidth * 0.6)) : narrow ? 12 : browsing ? 24 : 16, longestName);
  // The argument hint after each command name (`[model]`, `<agent> <task>`), in its own dim column so the
  // summaries still start at one x. It gives way first as the terminal narrows.
  const hints = surface === "command" && !browsing ? shown.map((entry) => slashMenuArgHint(entry) ?? "") : shown.map(() => "");
  const hintCap = innerWidth >= 90 ? 22 : innerWidth >= 70 ? 16 : innerWidth >= 56 ? 10 : 0;
  const hintWidth = Math.min(hintCap, Math.max(0, ...hints.map((hint) => cellWidth(hint))));
  // QA #16 — the footer degrades gracefully instead of wrapping: full → terse → minimal.
  const footerCandidates = surface === "command" ? [] : footerCandidatesFor(surface, quickPickEnabled);
  const footer = footerCandidates.find((candidate) => candidate.length <= innerWidth) ?? footerCandidates.at(-1);
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.glow}
      backgroundColor={theme.panel}
      paddingX={1}
      {...(columns !== undefined ? { width: columns } : {})}
      {...(lockedRows !== undefined ? { height: Math.max(3, Math.min(lockedRows, terminalBudget)) } : {})}
    >
      {contextShown ? (
        <Text wrap="truncate">
          <Text color={theme.accentBright}>{"choose "}</Text>
          <Text bold color={theme.text}>{contextEntry.name}</Text>
          <Text color={theme.muted}>{` value — ${contextEntry.summary}`}</Text>
        </Text>
      ) : null}
      {tabs.length > 0 ? <SlashMenuTabStrip theme={theme} tabs={tabs} columns={columns} /> : null}
      {above > 0 ? <Text color={theme.dim}>{`  ↑ ${above} more`}</Text> : null}
      {shown.map((entry, i) => {
        const active = start + i === selected;
        const quickPick = quickPickEnabled ? start + i + 1 : undefined;
        const truncated = !fileRows && cellWidth(entry.name) > nameWidth;
        const name = fileRows
          ? padToCells(truncatePathMiddle(entry.name, nameWidth), nameWidth)
          : padToCells(cutToCells(entry.name, nameWidth), nameWidth);
        // Only positions inside the visible text (a cut name keeps its ellipsis plain).
        const visibleChars = fileRows ? 0 : truncated ? headOf(entry.name, nameWidth - 1).length : entry.name.length;
        const hint = hintWidth > 0 ? padToCells(cutToCells(hints[i] ?? "", hintWidth), hintWidth) : "";
        // Budget the one-line summary against what remains of the row; never let it wrap.
        const used = 2 + nameWidth + (hintWidth > 0 ? 1 + hintWidth : 0) + (quickPick !== undefined ? 2 + String(quickPick).length : 0) + 2;
        const summary = truncateToWidth(`${entry.recent === true ? "recent · " : ""}${slashMenuText(entry)}`, innerWidth - used);
        return (
          <Box key={entry.name}>
            <Text wrap="truncate" color={active ? theme.accentBright : theme.dim}>{active ? "▸ " : "  "}</Text>
            <Text wrap="truncate" bold={active} color={active ? theme.accent : theme.text}>
              {highlightMatches(name, (entry.matchPositions ?? []).filter((position) => position < visibleChars), theme)}
            </Text>
            {hintWidth > 0 ? <Text wrap="truncate" color={theme.dim}>{` ${hint}`}</Text> : null}
            {quickPick !== undefined ? <Text wrap="truncate" color={theme.dim}>{`  ${quickPick}`}</Text> : null}
            {summary.length > 0 ? <Text wrap="truncate" color={theme.muted}>{`  ${summary}`}</Text> : null}
          </Box>
        );
      })}
      {below > 0 ? <Text color={theme.dim}>{`  ↓ ${below} more`}</Text> : null}
      {selectedPreview !== undefined && plan.previewRows > 0 ? (
        // `showSummary={false}` — the highlighted row directly above already prints this summary;
        // repeating it here truncated at a different column was one line of pure duplication on
        // every menu frame.
        <SlashCommandPreviewPanel theme={theme} preview={selectedPreview} label="learn" showSummary={false} maxRows={plan.previewRows} {...(columns !== undefined ? { columns } : {})} />
      ) : null}
      {lockedRows !== undefined ? <Box flexGrow={1} /> : null}
      {footer !== undefined && budget >= 4 ? <Text wrap="truncate" color={theme.dim}>{footer}</Text> : null}
    </Box>
  );
}

/**
 * The text of a row with the characters the query matched marked: bold and underlined in the bright
 * accent, so the highlight still reads on a terminal without color (NO_COLOR keeps bold and underline).
 * The plain text is unchanged — only its styling differs.
 */
export function highlightMatches(text: string, positions: readonly number[], theme: TuiTheme): ReactNode {
  if (positions.length === 0) {
    return text;
  }
  const hit = new Set(positions);
  const parts: ReactNode[] = [];
  let run = "";
  let runHit = false;
  const flush = (): void => {
    if (run.length === 0) {
      return;
    }
    parts.push(runHit
      ? <Text key={parts.length} bold underline color={theme.accentBright}>{run}</Text>
      : run);
    run = "";
  };
  [...text].forEach((char, index) => {
    const isHit = hit.has(index);
    if (isHit !== runHit) {
      flush();
      runHit = isHit;
    }
    run += char;
  });
  flush();
  return parts;
}

/**
 * The argument hint a command row shows after its name: from its usage (`/model [model]` → `[model]`),
 * else from its value picker (`/effort` → `<low|medium|high|xhigh|max>`). Undefined when it takes none.
 */
export function slashMenuArgHint(entry: SlashMenuEntry): string | undefined {
  if (!entry.name.startsWith("/")) {
    return undefined;
  }
  const fromUsage = slashCommandArgumentHint(entry);
  if (fromUsage !== undefined) {
    return fromUsage;
  }
  const values = slashArgChoices(entry.name).map((choice) => choice.value);
  return values.length > 0 ? `<${values.join("|")}>` : undefined;
}

export interface SlashCommandHintProps extends WithTheme {
  readonly entry: SlashMenuEntry;
  readonly columns?: number;
}

export function SlashCommandHint({ theme, entry, columns }: SlashCommandHintProps) {
  useOverTheChat(true);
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
        suffix={entry.enter !== undefined ? `— ${entry.enter}` : "— keep typing values; Enter sends"}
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
  /** Hold the card at this many rows (see {@link SlashMenuProps.lockedRows}). */
  readonly lockedRows?: number;
}

/**
 * The did-you-mean card for an unknown slash command. Deliberately light: one "no command" line, up to
 * three suggestions, one footer. No preview card, no legend — recovery should weigh less than the typo.
 */
export function SlashNoMatchesHint({ theme, token, suggestions = [], selected = 0, columns, lockedRows }: SlashNoMatchesHintProps) {
  useOverTheChat(true);
  const suggestionIndex = Math.max(0, Math.min(selected, suggestions.length - 1));
  const nameWidth = suggestions.length > 0 ? Math.min(16, Math.max(...suggestions.map((entry) => entry.name.length))) : 0;
  // Border, the "No command" line, the suggestions and the footer: hold the height only when they fit it.
  const contentRows = 2 + 1 + suggestions.length + 1;
  const held = lockedRows !== undefined && lockedRows >= contentRows ? lockedRows : undefined;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.dim}
      backgroundColor={theme.panel}
      paddingX={1}
      {...(columns !== undefined ? { width: columns } : {})}
      {...(held !== undefined ? { height: held } : {})}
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
            <Text color={theme.muted}>{`  ${slashMenuText(entry)}`}</Text>
          </Box>
        );
      })}
      {held !== undefined ? <Box flexGrow={1} /> : null}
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

/** The first tab, which `/` and Ctrl-P open on: every command. */
export const SLASH_MENU_ALL = "all";

/** The tabs of these commands: All, then those that hold one. Commands that all stand under one tab need none. */
export function slashMenuCategoryIds(entries: readonly SlashMenuEntry[]): readonly string[] {
  const places = new Set(entries.map((entry) => slashMenuPlace(entry)));
  const tabs = SLASH_MENU_TABS.map(({ id }) => id).filter((id) => places.has(id));
  return tabs.length > 0 && places.size > 1 ? [SLASH_MENU_ALL, ...tabs] : [];
}

/** The rows of one tab, in the order of the whole list. */
export function slashMenuTabRows<T extends SlashMenuEntry>(entries: readonly T[], id: string | undefined): readonly T[] {
  return id === undefined || id === SLASH_MENU_ALL ? entries : entries.filter((entry) => slashMenuPlace(entry) === id);
}

/** The tab ←/→ go to from `current`, round the strip. */
export function slashMenuNextCategory(ids: readonly string[], current: string | undefined, direction: 1 | -1): string | undefined {
  const index = Math.max(0, ids.indexOf(current ?? SLASH_MENU_ALL));
  return ids[(index + direction + ids.length) % ids.length];
}

export function slashMenuCategoryTabs(entries: readonly SlashMenuEntry[], activeCategory: string = SLASH_MENU_ALL): readonly SlashMenuCategoryTab[] {
  return slashMenuCategoryIds(entries).map((id) => ({
    id,
    label: SLASH_MENU_TABS.find((tab) => tab.id === id)?.label ?? "All",
    count: slashMenuTabRows(entries, id).length,
    active: id === activeCategory,
  }));
}

/**
 * The tab line: every tab, the open one in brackets with the number of its commands. Where that does not fit, only
 * the open one, with a mark on each side that has more. It never wraps.
 */
export function slashMenuTabLine(tabs: readonly SlashMenuCategoryTab[], columns?: number): {
  readonly before: string;
  readonly open: string;
  readonly after: string;
} {
  const at = Math.max(0, tabs.findIndex((tab) => tab.active));
  const open = `[${tabs[at]!.label} ${tabs[at]!.count}]`;
  const before = tabs.slice(0, at).map((tab) => `${tab.label}  `).join("");
  const after = tabs.slice(at + 1).map((tab) => `  ${tab.label}`).join("");
  return before.length + open.length + after.length <= slashMenuInnerWidth(columns)
    ? { before, open, after }
    : { before: at > 0 ? "‹ " : "", open, after: at < tabs.length - 1 ? " · more ›" : "" };
}

export interface SlashMenuTabStripProps extends WithTheme {
  readonly tabs: readonly SlashMenuCategoryTab[];
  readonly columns?: number | undefined;
}

export function SlashMenuTabStrip({ theme, tabs, columns }: SlashMenuTabStripProps) {
  const { before, open, after } = slashMenuTabLine(tabs, columns);
  return (
    <Text wrap="truncate" color={theme.muted}>
      {before}<Text bold color={theme.accentBright}>{open}</Text>{after}
    </Text>
  );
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

export type SlashMenuDetailRow = SlashCommandPreviewRow;

export function slashMenuDetailRows(entry: SlashMenuEntry): readonly SlashMenuDetailRow[] {
  return buildSlashCommandPreview(entry).rows;
}

/**
 * Whether the tab strip has room. On a very short terminal it is the first line to go: a row scrolled into
 * the middle of the list needs its `↑ N more` and `↓ N more` lines, and without the room for all three the
 * rows drew over each other. ←/→ still switch the groups when the strip is not drawn.
 */
export function slashMenuStripFits(terminalBudget: number, lockedRows: number | undefined): boolean {
  const budget = lockedRows !== undefined ? Math.min(terminalBudget, lockedRows) : terminalBudget;
  // The border, the strip, then one row with a line above and below it.
  return budget - 2 - 1 >= 3;
}

/** Merged into the `SlashMenuEntry` declared above (declared here so the lines above do not move). */
export interface SlashMenuEntry {
  /** What Enter does with the values typed so far, when that depends on them. */
  readonly enter?: string;
}

/** What stands behind `/team` decides what Enter does. A person's own /team is theirs. */
function withTypedHint(typed: string, entry: SlashMenuEntry | undefined): SlashMenuEntry | undefined {
  return entry?.name === "/team" && (entry.source ?? "builtin") === "builtin" ? teamHint(entry, typed) : entry;
}
// Imported last so the lines above do not move.
import { teamHint } from "../team-command.js";
