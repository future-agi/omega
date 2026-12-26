import { Box, Text, useStdout } from "ink";
import type { WithTheme } from "../types.js";
import type { TuiSlashCommandInfo } from "../slash.js";
import { searchCommands } from "../command-search.js";
import { slashDiscoveryHasCommandCenter } from "../slash-discovery.js";
import { slashMenuOffers, slashMenuOrder, slashMenuText } from "../slash-menu-words.js";
import { useLiveState } from "../live-state.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import { ChoiceHint } from "./choice-hint.js";
import { MenuLine, menuNameWidth, plainName, slashMenuInnerWidth, slashMenuWindow } from "./SlashMenu.js";

/** The most lines of the list, however tall the window is. */
const PALETTE_MAX_RESULTS = 10;
/** What stands around the list: a row above, the search, a row, then a row, the hint, the two rows at the bottom and one that Ink keeps free. */
const PALETTE_OTHER_ROWS = 8;

/** How many lines of the list fit into a window of this height. */
export function paletteRowsIn(rows: number | undefined): number {
  return rows === undefined || !Number.isFinite(rows) || rows <= 0 ? PALETTE_MAX_RESULTS : Math.max(1, Math.min(PALETTE_MAX_RESULTS, rows - PALETTE_OTHER_ROWS));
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

/** Every command in one list that is searched by typing: Ctrl-P by default (rebindable via /keymap, see keymap.ts). */
export function CommandPalette({ theme, commands, onSelect, onCancel, columns, rows }: CommandPaletteProps) {
  const { stdout } = useStdout();
  // The key handler works from the live copies: Enter can come before the screen shows what was typed.
  const [query, setQuery, liveQuery] = useLiveState("");
  const [sel, setSel, liveSel] = useLiveState(0);
  const { results, clamped } = paletteRows(commands, query, sel);
  const width = slashMenuInnerWidth(columns);
  const { start, count } = slashMenuWindow(results.length, clamped, paletteRowsIn(rows ?? stdout?.rows));

  usePickerInput((input, key, pasted) => {
    const { results, clamped } = paletteRows(commands, liveQuery(), liveSel());
    const search = (next: string): void => {
      setQuery(next);
      setSel(0);
    };
    if (pasted) {
      search(liveQuery() + (filterChunkText(input) ?? ""));
      return;
    }
    // Ctrl-C closes like Esc (Ink reports it as `c` + ctrl; exitOnCtrlC is off app-wide).
    if (key.escape || (key.ctrl && input === "c")) { onCancel(); return "closed"; }
    if (key.return) {
      const selected = results[clamped];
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

  const nameWidth = menuNameWidth(results.map(({ name }) => plainName(name)), width);
  return (
    <Box flexDirection="column" paddingX={2} marginTop={1} {...(columns !== undefined ? { width: columns } : {})}>
      <Text color={query === "" ? theme.muted : theme.text} wrap="truncate-start">
        {query === "" ? "Type to search the commands" : `${query}▍`}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {results.length === 0 ? <Text color={theme.muted}>{"Nothing found."}</Text> : null}
        {results.slice(start, start + count).map((command, offset) => (
          <MenuLine key={command.name} theme={theme} isMarked={start + offset === clamped} name={plainName(command.name)} nameWidth={nameWidth} words={slashMenuText(command)} width={width} />
        ))}
      </Box>
      <Box marginTop={1}>
        <ChoiceHint theme={theme} {...(results.length === 0 ? { text: "Esc back" } : {})} />
      </Box>
    </Box>
  );
}

/** Every command that a search finds, best first; before anything is typed the list that a bare "/" shows, in its order. */
function paletteRows(commands: readonly TuiSlashCommandInfo[], query: string, sel: number) {
  const found = searchCommands(query, commands, commands.length);
  const results = query.trim().length === 0 && slashDiscoveryHasCommandCenter(commands) ? slashMenuOrder(found.filter(slashMenuOffers)) : found;
  return { results, clamped: Math.min(sel, Math.max(0, results.length - 1)) };
}

function stripCommandPaletteScore(
  command: TuiSlashCommandInfo & { readonly score?: number },
): TuiSlashCommandInfo {
  const copy: Record<string, unknown> = { ...command };
  delete copy.score;
  return copy as unknown as TuiSlashCommandInfo;
}
