import { ChoiceHint, PAGE_HINT } from "./choice-hint.js";
import { Box, Text, useInput, useStdout } from "ink";
import { useRef } from "react";
import { cellWidth, cutToCells } from "../../cell-width.js";
import { insideMargins, isLowWindow } from "../page.js";
import { rolesOf } from "../theme.js";
import type { WithTheme } from "../types.js";
import { ListCard, listCardRows } from "./surface/ListCard.js";
import { MarkedRow } from "./surface/MarkedRow.js";
import { Row } from "./surface/Row.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { keyBindingGlyph } from "../keybindings.js";
import type { TuiKeymap, TuiKeymapAction } from "../keymap.js";

/**
 * W2-13 — the `?`-on-an-empty-composer quick-help sheet. A bare `?` typed into an empty composer
 * (never mid-text) pops this over the input: the keys that DO something in the composer's CURRENT
 * state, plus the three highest-value slash commands this user has exercised least (a gentle "you
 * haven't tried these yet"). Everything here is a pure, tested projection — the Ink component is a
 * thin shell — and every row states what the build does RIGHT NOW, never a promise.
 */

/** Which composer state the sheet describes. Only `idle`/`busy` are reachable: `?` fires from the
 *  composer, and while another overlay owns the keyboard the composer isn't mounted to receive it. */
export type QuickHelpMode = "idle" | "busy";

/** One shortcut row: a key chord and the present-tense effect it has in this state right now. */
export interface QuickHelpKeyRow {
  readonly keys: string;
  readonly label: string;
  /** Set when `/keymap` can rebind this row's chord: the sheet then shows the ACTIVE chord. */
  readonly rebind?: TuiKeymapAction;
  /** The default glyph inside `keys` that a rebind replaces (`⌃R` in `↑ · ⌃R`); the whole `keys` when absent. */
  readonly rebindGlyph?: string;
}

/** A slash command surfaced because the user under-uses it — carries its REAL registry summary. */
export interface QuickHelpCommand {
  readonly name: string;
  readonly summary: string;
}

/** The fully-resolved sheet: a state banner, the state's key rows, an optional note, and ≤3 commands. */
export interface QuickHelpSheet {
  readonly mode: QuickHelpMode;
  readonly stateLabel: string;
  readonly keys: readonly QuickHelpKeyRow[];
  readonly columns: readonly [QuickHelpColumn, QuickHelpColumn, QuickHelpColumn];
  readonly commands: readonly QuickHelpCommand[];
  readonly note?: string;
}

/** Codex-style 3-column grouped shortcut reference (`Compose | Session | Transcript`). */
export type QuickHelpColumnId = "compose" | "session" | "transcript";

export interface QuickHelpColumn {
  readonly id: QuickHelpColumnId;
  readonly title: string;
  readonly rows: readonly QuickHelpKeyRow[];
}

/** Minimum terminal width to render the 3-column Codex-style grid; below this falls back cleanly. */
export const QUICK_HELP_THREE_COLUMN_MIN_WIDTH = 96;

const QUICK_HELP_COMPOSE_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "/", label: "commands" },
  { keys: "@", label: "files, skills, agents" },
  { keys: "!", label: "shell command" },
  { keys: "⌥⏎ ⇧⏎", label: "new line" },
  { keys: "↑ · ⌃R", label: "recall or search", rebind: "history-search", rebindGlyph: "⌃R" },
  { keys: "⌃S", label: "stash / steer busy" },
  { keys: "Esc Esc", label: "edit last message" },
];

const QUICK_HELP_SESSION_IDLE_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "⏎", label: "send message" },
  { keys: "⇧Tab", label: "change mode" },
  { keys: "⌃P", label: "command palette", rebind: "palette" },
  { keys: "Alt+,/.", label: "less / more effort" },
  { keys: "⌃A", label: "helpers & team" },
  { keys: "Esc", label: "cancel / dismiss" },
  { keys: "⌃C", label: "quit" },
];

const QUICK_HELP_SESSION_BUSY_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "⏎", label: "queue follow-up" },
  { keys: "⌃S", label: "steer next tool" },
  { keys: "Esc", label: "steers from here" },
  { keys: "⇧Tab", label: "change mode" },
  { keys: "⌃P", label: "command palette", rebind: "palette" },
  { keys: "⌃A", label: "active helpers" },
  { keys: "⌃C", label: "stop the turn" },
];

const QUICK_HELP_TRANSCRIPT_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "F4", label: "open the work steps" },
  { keys: "⌃T", label: "transcript pager" },
  { keys: "PgUp/Dn", label: "scroll transcript" },
  { keys: "/btw", label: "ask beside the chat" },
  { keys: "/diff", label: "split file diffs" },
  { keys: "/rewind", label: "revert or keep files" },
  { keys: "/copy", label: "copy answer / code" },
  { keys: "/keymap", label: "customize shortcuts" },
];

/** Build the 3 grouped shortcut columns (`Compose | Session | Transcript`) with active keymap chords. */
export function buildQuickHelpColumns(
  mode: QuickHelpMode,
  keymap?: TuiKeymap,
): readonly [QuickHelpColumn, QuickHelpColumn, QuickHelpColumn] {
  return [
    { id: "compose", title: "Compose", rows: resolveQuickHelpKeys(QUICK_HELP_COMPOSE_KEYS, keymap) },
    {
      id: "session",
      title: "Session",
      rows: resolveQuickHelpKeys(mode === "busy" ? QUICK_HELP_SESSION_BUSY_KEYS : QUICK_HELP_SESSION_IDLE_KEYS, keymap),
    },
    { id: "transcript", title: "Transcript", rows: resolveQuickHelpKeys(QUICK_HELP_TRANSCRIPT_KEYS, keymap) },
  ];
}

/**
 * IDLE keys, written with their DEFAULT chords. A row `/keymap` can rebind names its action, and
 * {@link resolveQuickHelpKeys} swaps in the ACTIVE chord, so after `/keymap set palette ctrl+o` the
 * sheet says ⌃O, as `/keys` does.
 */
export const QUICK_HELP_IDLE_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "⏎", label: "send  ·  ⌥⏎ · ⇧⏎ for a newline" },
  { keys: "/", label: "commands  ·  @ to attach a file" },
  { keys: "↑ · ⌃R", label: "recall or search your earlier messages", rebind: "history-search", rebindGlyph: "⌃R" },
  { keys: "⌃P", label: "command palette — fuzzy-search every command", rebind: "palette" },
  { keys: "⌃T", label: "transcript pager — full tool output · /copy · /raw" },
  { keys: "Esc Esc", label: "bring your last message back to edit" },
  { keys: "⌃C", label: "quit" },
];

/**
 * BUSY keys — the Wave-2 verbs while a turn runs: steer (interrupt → your next message steers),
 * queue (a follow-up lands after the turn), and the pager (read what the tools produced so far).
 * The plan/todo panel needs no key, so it rides in {@link QUICK_HELP_BUSY_NOTE}.
 */
export const QUICK_HELP_BUSY_KEYS: readonly QuickHelpKeyRow[] = [
  { keys: "⏎", label: "queue a follow-up — it runs after this turn" },
  { keys: "⌃S", label: "steer now — inject the draft (or newest queued message) at the next safe boundary" },
  { keys: "Esc", label: "interrupt — your next message steers from here" },
  { keys: "⌃T", label: "transcript pager — the tool output so far" },
  { keys: "⌃A", label: "see your helpers (while they work; /team always)" },
  { keys: "⌃C", label: "stop the turn" },
];

/** The todo/plan verb: it's a panel, not a key, so it's stated as the busy sheet's footnote. */
export const QUICK_HELP_BUSY_NOTE = "the plan checklist under the prompt ticks each step as it lands";

/**
 * The curated high-value catalog, ordered most-worth-teaching first (the order breaks usage ties).
 * These are only CANDIDATES — {@link resolveQuickHelpCommands} keeps a name only if it is a real,
 * currently-registered command, and takes its summary from the live registry, so the sheet can
 * never advertise a command that does not exist.
 */
export const QUICK_HELP_HIGH_VALUE: readonly string[] = [
  "/compact",
  "/schedule",
  "/talk",
  "/overview",
  "/import",
  "/skills",
  "/diff",
  "/keymap",
  "/memory",
  "/processes",
  "/workflow",
  "/resume",
];

/** The leading whitespace-delimited token of a submitted line, lower-cased (its command, if any). */
function firstToken(line: string): string {
  return (line.trim().split(/\s+/)[0] ?? "").toLowerCase();
}

/** How many times `name` was the command of a submitted history line (case-insensitive, whole token). */
export function countCommandUsage(history: readonly string[], name: string): number {
  const needle = name.toLowerCase();
  let count = 0;
  for (const line of history) {
    if (firstToken(line) === needle) {
      count += 1;
    }
  }
  return count;
}

/**
 * Intersect the curated high-value NAMES with the commands actually available, preserving the
 * curated order and pulling each summary from the live registry entry. A name with no live match
 * (or an alias-only stub) is dropped — existence is guaranteed for everything returned.
 */
export function resolveQuickHelpCommands(
  available: readonly QuickHelpCommand[],
  highValueNames: readonly string[] = QUICK_HELP_HIGH_VALUE,
): readonly QuickHelpCommand[] {
  const byName = new Map<string, QuickHelpCommand>();
  for (const entry of available) {
    byName.set(entry.name.toLowerCase(), entry);
  }
  const out: QuickHelpCommand[] = [];
  const seen = new Set<string>();
  for (const name of highValueNames) {
    const key = name.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    const entry = byName.get(key);
    if (entry !== undefined && entry.summary.trim().length > 0) {
      out.push({ name: entry.name, summary: entry.summary });
      seen.add(key);
    }
  }
  return out;
}

/**
 * The `limit` LEAST-used candidates (lowest history count first). A stable sort keeps the curated
 * order among ties, so a never-used command that ranks high in the catalog surfaces first — the
 * point is to teach commands this user hasn't discovered, not to rank by raw frequency.
 */
export function pickUnderusedCommands(
  history: readonly string[],
  candidates: readonly QuickHelpCommand[],
  limit = 3,
): readonly QuickHelpCommand[] {
  return candidates
    .map((command, index) => ({ command, index, uses: countCommandUsage(history, command.name) }))
    .sort((a, b) => (a.uses !== b.uses ? a.uses - b.uses : a.index - b.index))
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.command);
}

/**
 * Show each rebindable row with the chord the ACTIVE keymap gives its action (pure). With no keymap,
 * or an action the keymap does not hold, the row keeps its default chord.
 */
export function resolveQuickHelpKeys(rows: readonly QuickHelpKeyRow[], keymap?: TuiKeymap): readonly QuickHelpKeyRow[] {
  if (keymap === undefined) {
    return rows;
  }
  return rows.map((row) => {
    const binding = row.rebind !== undefined ? keymap.get(row.rebind) : undefined;
    if (binding === undefined) {
      return row;
    }
    const glyph = keyBindingGlyph(binding);
    return { ...row, keys: row.rebindGlyph !== undefined ? row.keys.replace(row.rebindGlyph, glyph) : glyph };
  });
}

/** Fold state + history + the live command registry + the active keymap into the renderable sheet (pure). */
export function buildQuickHelp(input: {
  readonly mode: QuickHelpMode;
  readonly history: readonly string[];
  readonly commands: readonly QuickHelpCommand[];
  readonly highValueNames?: readonly string[];
  readonly commandLimit?: number;
  /** The ACTIVE keymap (defaults plus `/keymap` overrides); absent shows the default chords. */
  readonly keymap?: TuiKeymap;
}): QuickHelpSheet {
  const { mode, history, commands, highValueNames, commandLimit = 3, keymap } = input;
  const resolved = resolveQuickHelpCommands(commands, highValueNames ?? QUICK_HELP_HIGH_VALUE);
  const sheet: QuickHelpSheet = {
    mode,
    stateLabel: mode === "busy" ? "Omega is working" : "ready for your message",
    keys: resolveQuickHelpKeys(mode === "busy" ? QUICK_HELP_BUSY_KEYS : QUICK_HELP_IDLE_KEYS, keymap),
    columns: buildQuickHelpColumns(mode, keymap),
    commands: pickUnderusedCommands(history, resolved, commandLimit),
    ...(mode === "busy" ? { note: QUICK_HELP_BUSY_NOTE } : {}),
  };
  return sheet;
}

export interface QuickHelpProps extends WithTheme {
  readonly mode: QuickHelpMode;
  /** Submitted-input history — drives the "commands you haven't tried" ranking. */
  readonly history: readonly string[];
  /** The live command registry (name + summary) — the only source of the surfaced commands. */
  readonly commands: readonly QuickHelpCommand[];
  /** Terminal width — caps the card so it doesn't stretch into a full-width empty band. */
  readonly columns?: number;
  /** Test seam: override the curated high-value catalog. */
  readonly highValueNames?: readonly string[];
  /** The ACTIVE keymap, so a rebound chord shows as rebound (App passes its resolved keymap). */
  readonly keymap?: TuiKeymap;
  /** Close the sheet (Esc, `?` again, Enter, Ctrl-C — or any key it does not own). */
  readonly onClose: () => void;
  /** Text typed while the sheet was up, handed to the (empty) composer as the sheet closes. */
  readonly onType?: (text: string) => void;
}

/**
 * A key typed within this long of the sheet opening is the user typing THROUGH the `?` (a question
 * like `?how do I undo`), so the `?` that opened the sheet is kept; later typing starts a new message.
 */
export const QUICK_HELP_TYPE_THROUGH_MS = 1_000;

/** The empty row above, the two rows at the bottom and the one that Ink keeps free. */
const ROWS_AROUND = 4;

interface QuickHelpKey {
  readonly escape?: boolean;
  readonly return?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  /** Navigation keys carry no text; like every other key they just close the sheet. */
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
}

export type QuickHelpKeyAction =
  | { readonly kind: "close" }
  /** Close, and put this text in the composer. */
  | { readonly kind: "type"; readonly text: string };

/**
 * Pure key dispatch for the sheet. It is a cheat sheet, not a modal: it used to swallow every key but
 * Esc/Enter/`?`, so `?how do I undo⏎` left an empty composer and sent nothing, and the footer's
 * "/ to browse every command" did nothing. Now every key closes it; printable text (and `/`) goes to
 * the composer.
 */
export function quickHelpKeyAction(input: string, key: QuickHelpKey, openForMs: number): QuickHelpKeyAction {
  if (key.escape || key.return || key.ctrl || key.meta || input === "?") {
    return { kind: "close" };
  }
  const text = sanitizeStrayPromptText(input);
  if (text === undefined) {
    return { kind: "close" };
  }
  if (text.startsWith("/")) {
    return { kind: "type", text };
  }
  return { kind: "type", text: openForMs < QUICK_HELP_TYPE_THROUGH_MS ? `?${text}` : text };
}

/**
 * The quick-help overlay. Thin shell over {@link buildQuickHelp}: it owns only its own dismiss keys
 * (Esc / `?` toggle / Enter) while mounted — App stands its global handler down for the duration,
 * exactly like every other overlay.
 */
export function QuickHelp({ theme, mode, history, commands, columns, highValueNames, keymap, onClose, onType }: QuickHelpProps) {
  const sheet = buildQuickHelp({
    mode,
    history,
    commands,
    ...(highValueNames !== undefined ? { highValueNames } : {}),
    ...(keymap !== undefined ? { keymap } : {}),
  });
  const { stdout } = useStdout();
  const openedAtRef = useRef(Date.now());
  useInput((input, key) => {
    const action = quickHelpKeyAction(input, key, Date.now() - openedAtRef.current);
    onClose();
    if (action.kind === "type") { onType?.(action.text); }
  });

  const cardCols = columns ?? stdout?.columns ?? 80;
  const innerWidth = Math.max(20, insideMargins(cardCols));
  const useThreeColumns = cardCols >= QUICK_HELP_THREE_COLUMN_MIN_WIDTH;
  const keyWidth = Math.max(...sheet.keys.map((row) => cellWidth(row.keys)), 6);
  const nameWidth = Math.max(...sheet.commands.map((command) => cellWidth(command.name)), keyWidth);
  const isLow = isLowWindow(stdout?.rows);
  const gridRowCount = useThreeColumns
    ? 1 + Math.max(...sheet.columns.map((col) => col.rows.length))
    : sheet.keys.length;
  // The keys come first: where both have no room, the commands stand only in `/`.
  const taken = gridRowCount + (sheet.note === undefined ? 0 : 1) + listCardRows(theme, stdout?.rows) + ROWS_AROUND;
  const hasCommands = sheet.commands.length > 0 && taken + sheet.commands.length + (isLow ? 1 : 2) <= (stdout?.rows ?? Number.POSITIVE_INFINITY);

  // Compute crisp 3-column geometry (`Compose | Session | Transcript`) when wide enough.
  const colGap = 3;
  const colWidth = Math.max(24, Math.floor((innerWidth - colGap * 2) / 3));
  const colStarts = [0, colWidth + colGap, (colWidth + colGap) * 2] as const;
  const colKeyWidths = sheet.columns.map((col) => Math.min(11, Math.max(...col.rows.map((r) => cellWidth(r.keys)), 6)));
  const maxColRows = Math.max(...sheet.columns.map((col) => col.rows.length));

  const formatColLabel = (text: string, maxCells: number): string =>
    cellWidth(text) <= maxCells ? text : cutToCells(text, Math.max(4, maxCells));

  return (
    <Box flexDirection="column" marginTop={1}>
      <ListCard theme={theme} columns={cardCols} rows={stdout?.rows} title="✦ Keys" foot={<ChoiceHint theme={theme} text={PAGE_HINT} />}>
        {useThreeColumns ? (
          <>
            <Row
              theme={theme}
              columns={cardCols}
              pieces={sheet.columns.map((col, ci) => ({
                at: colStarts[ci]!,
                words: col.title,
                tone: "ice" as const,
                bold: true,
              }))}
            />
            {Array.from({ length: maxColRows }, (_, rowIdx) => {
              const pieces = sheet.columns.flatMap((col, ci) => {
                const entry = col.rows[rowIdx];
                if (entry === undefined) return [];
                const baseAt = colStarts[ci]!;
                const kw = colKeyWidths[ci]!;
                const labelBudget = Math.max(6, colWidth - kw - 2);
                return [
                  { at: baseAt, words: formatColLabel(entry.keys, kw), tone: "accent" as const, bold: true },
                  { at: baseAt + kw + 2, words: formatColLabel(entry.label, labelBudget), tone: "text" as const },
                ];
              });
              return <Row key={`grid-${rowIdx}`} theme={theme} columns={cardCols} pieces={pieces} />;
            })}
          </>
        ) : (
          sheet.keys.map((row) => (
            <MarkedRow
              key={row.keys}
              theme={theme}
              isMarked={false}
              words={row.keys}
              more={row.label}
              moreAt={nameWidth + 3}
            />
          ))
        )}
        {sheet.note === undefined ? null : <Text color={rolesOf(theme).muted}>{sheet.note}</Text>}
        {hasCommands ? (
          <>
            {isLow ? null : <Text> </Text>}
            <Row theme={theme} columns={cardCols} pieces={[{ at: 0, words: "You have not used these yet", tone: "ice", bold: true }]} />
            {sheet.commands.map((command) => (
              <MarkedRow
                key={command.name}
                theme={theme}
                isMarked={false}
                words={command.name}
                more={command.summary}
                moreAt={nameWidth + 3}
              />
            ))}
          </>
        ) : null}
      </ListCard>
    </Box>
  );
}
