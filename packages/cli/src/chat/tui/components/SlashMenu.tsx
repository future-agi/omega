import { useOverTheChat } from "../use-over-the-chat.js";
import { Box, Text, useStdout } from "ink";
import {
  slashDiscoveryHasCommandCenter,
  slashDiscoveryRank,
  slashDiscoverySearchText,
  slashDiscoverySuggestions,
  slashDiscoveryVisibility,
} from "../slash-discovery.js";
import { slashMenuOffers, slashMenuOrder, slashMenuText } from "../slash-menu-words.js";
import { slashAsks } from "../slash-asks.js";
import { fuzzyMatch, prefixPositions, recencyOf } from "../slash-fuzzy.js";
import { SLASH_LISTED_AFTER_1_9_0, SLASH_NAMES_THAT_RAN_ANOTHER } from "../slash-newer-commands.js";
import { SLASH_ENTER_GUARDED } from "../slash-menu-enter.js";
import { markOf, moreInList } from "./choice-hint.js";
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

/** The most rows a list above the message box takes, however tall the window is. */
export const MENU_ROWS = 10;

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

/** How many recently used commands bare "/" lists first. One that ends, deletes or starts something again is never among them. */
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
    .filter((item) => item.weight > 0 && !SLASH_ENTER_GUARDED.has((item.entry.builtinName ?? item.entry.name).toLowerCase()))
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
 * How many of `lines` a menu shows in `room` rows, ten at most, and whether a line below them says how many more there are. That line is an
 * extra one where the window has a row to spare. In a lower one the list gives a row for it, so the menu is never higher than without it.
 */
export function menuRows(lines: number, room: number, saysMore: boolean): { readonly rows: number; readonly hasMore: boolean } {
  const rows = Math.min(MENU_ROWS, room);
  const hasMore = saysMore && lines > rows && room > 2;
  return { rows: hasMore && room < MENU_ROWS + 2 ? rows - 1 : rows, hasMore };
}

/** Which list this is: the commands, the values of one (`/effort <value>`), or the files behind `@`. */
export type SlashMenuSurface = "command" | "value" | "file";

export interface SlashMenuProps extends WithTheme {
  readonly entries: readonly SlashMenuEntry[];
  /** The marked line; -1 while Enter sends what is typed. */
  readonly selected: number;
  readonly columns?: number;
  /** Rows the list may take; from the height of the window ({@link slashMenuRowBudget}) without it. */
  readonly maxRows?: number;
  readonly surface?: SlashMenuSurface;
  /** Nothing is typed to search it yet: a list that does not fit says how many more there are, and that typing finds one. */
  readonly saysMore?: boolean;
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

/** The name as a person says it, without the sign that is typed in front of it. */
export const plainName = (name: string): string => name.replace(/^\//u, "");

/** What stands beside a name begins with a capital letter, as a sentence does. */
const asSentence = (words: string): string => {
  const [first = ""] = words;
  return `${first.toLocaleUpperCase()}${words.slice(first.length)}`;
};

interface MenuLineProps extends WithTheme {
  readonly isMarked: boolean;
  readonly name: string;
  readonly nameWidth: number;
  readonly words: string;
  readonly width: number;
  /** The letters of the name that were typed. */
  readonly hits?: readonly number[];
}

/** One line of every list above the message box: the mark, a name, what it does. It is never wrapped. */
export function MenuLine({ theme, isMarked, name, nameWidth, words, width, hits = [] }: MenuLineProps) {
  const room = width - 2 - nameWidth - 2;
  return (
    <Text wrap="truncate">
      <Text color={theme.accentBright}>{markOf(isMarked)}</Text>
      <Text bold={isMarked} color={theme.text}>
        {highlightMatches(padToCells(cutToCells(name, nameWidth), nameWidth), hits, theme)}
      </Text>
      {words === "" || room < 4 ? null : <Text color={theme.muted}>{`  ${cutToCells(asSentence(words), room)}`}</Text>}
    </Text>
  );
}

/** The width of the names' column: the longest name has room, and the sentence beside it too. */
export function menuNameWidth(names: readonly string[], width: number): number {
  return Math.min(Math.max(1, ...names.map((name) => cellWidth(name))), width < 50 ? 14 : 28);
}

/**
 * The list that opens above the message box for `/`, for the values of a command and for `@`: as high as it has lines, ten at most, and the
 * marked line is always in it.
 */
export function SlashMenu({ theme, entries, selected, columns, maxRows, surface = "command", saysMore = false }: SlashMenuProps) {
  const { stdout } = useStdout();
  useOverTheChat(entries.length > 0);
  if (entries.length === 0) {
    return null;
  }
  const width = slashMenuInnerWidth(columns);
  const budget = maxRows ?? slashMenuRowBudget(stdout?.rows);
  const gap = budget > 4 ? 1 : 0; // the empty row that keeps the list apart from the chat above it
  const { rows, hasMore } = menuRows(entries.length, budget - gap, saysMore);
  const { start, count } = slashMenuWindow(entries.length, selected, rows);
  const shown = entries.slice(start, start + count);
  const isFile = surface === "file";
  // One column for the whole list, so that the sentences keep their place while it moves. A path takes the whole line and keeps its end.
  const nameWidth = isFile
    ? Math.min(Math.max(...shown.map(({ name }) => cellWidth(name))), width - 2)
    : surface === "value"
      ? Math.min(Math.max(...entries.map(({ name }) => cellWidth(name))), Math.max(14, Math.floor(width * 0.6)))
      : menuNameWidth(entries.map(({ name }) => plainName(name)), width);
  return (
    <Box flexDirection="column" paddingX={2} marginTop={gap} {...(columns !== undefined ? { width: columns } : {})}>
      {shown.map((entry, offset) => {
        const name = isFile ? truncatePathMiddle(entry.name, nameWidth) : plainName(entry.name);
        const before = entry.name.length - plainName(entry.name).length;
        const whole = cellWidth(name) <= nameWidth;
        return (
          <MenuLine
            key={entry.name}
            theme={theme}
            isMarked={start + offset === selected}
            name={name}
            nameWidth={nameWidth}
            words={isFile ? "" : slashMenuText(entry)}
            width={width}
            hits={isFile ? [] : (entry.matchPositions ?? []).map((at) => at - before).filter((at) => at >= 0 && (whole || at < headOf(name, nameWidth - 1).length))}
          />
        );
      })}
      {hasMore ? <Text color={theme.dim} wrap="truncate-end">{`  ${moreInList(entries.length - count, surface === "command" ? "type" : undefined)}`}</Text> : null}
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

export interface SlashCommandHintProps extends WithTheme {
  readonly entry: SlashMenuEntry;
  readonly columns?: number;
}

/** Behind a command that takes free words: what it does, and dim what to type. */
export function SlashCommandHint({ theme, entry, columns }: SlashCommandHintProps) {
  useOverTheChat(true);
  const asks = slashAsks(entry);
  const name = plainName(entry.name);
  return (
    <Box flexDirection="column" paddingX={2} marginTop={1} {...(columns !== undefined ? { width: columns } : {})}>
      <MenuLine theme={theme} isMarked={false} name={name} nameWidth={cellWidth(name)} words={entry.enter ?? slashMenuText(entry)} width={slashMenuInnerWidth(columns)} />
      {asks === undefined ? null : <Text color={theme.muted} wrap="truncate-end">{`  ${asks}`}</Text>}
    </Box>
  );
}

export interface SlashNoMatchesHintProps extends WithTheme {
  readonly token: string;
  readonly suggestions?: readonly SlashMenuEntry[];
  readonly selected?: number;
  readonly columns?: number;
}

/** For a command that does not exist: that it does not, and up to three that sound like it. None is marked before an arrow key. */
export function SlashNoMatchesHint({ theme, token, suggestions = [], selected = 0, columns }: SlashNoMatchesHintProps) {
  useOverTheChat(true);
  const width = slashMenuInnerWidth(columns);
  const nameWidth = menuNameWidth(suggestions.map(({ name }) => plainName(name)), width);
  return (
    <Box flexDirection="column" paddingX={2} marginTop={1} {...(columns !== undefined ? { width: columns } : {})}>
      <Text color={theme.text} wrap="truncate-end">{`There is no ${token}.${suggestions.length > 0 ? " Did you mean:" : ""}`}</Text>
      {suggestions.map((entry, index) => (
        <MenuLine key={entry.name} theme={theme} isMarked={index === selected} name={plainName(entry.name)} nameWidth={nameWidth} words={slashMenuText(entry)} width={width} />
      ))}
    </Box>
  );
}

export function slashMenuNoMatchSuggestions(
  token: string,
  entries: readonly SlashMenuEntry[],
): readonly SlashMenuEntry[] {
  return slashDiscoverySuggestions(token, entries.filter((entry) => entry.isAlias !== true), 3);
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
