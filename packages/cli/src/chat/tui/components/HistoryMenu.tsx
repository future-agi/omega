/** The earlier messages that hold the typed words (Ctrl-R), above the message box like the lists of `/` and `@`. */
import { useStdout } from "ink";
import { cutToCells } from "../../cell-width.js";
import { withHiddenKeys } from "../../hidden-keys.js";
import { historySearchPlaces, type HistorySearchState, type HistorySearchText } from "../history-search.js";
import type { WithTheme } from "../types.js";
import { useOverTheChat } from "../use-over-the-chat.js";
import { CHOICE_HINT } from "./choice-hint.js";
import { aroundHit, foundWords, nothingFound } from "./found-words.js";
import { MenuFrame } from "./menu-frame.js";
import {
  menuRows,
  placeInList,
  slashMenuInnerWidth,
  slashMenuRowBudget,
  slashMenuWindow,
} from "./SlashMenu.js";
import { listCardRows } from "./surface/ListCard.js";
import { MarkedRow } from "./surface/MarkedRow.js";

export interface HistoryMenuProps extends WithTheme {
  readonly history: readonly string[];
  readonly search: HistorySearchState;
  /** The text an entry is searched by (a paste token's content). */
  readonly searchText?: HistorySearchText;
  readonly columns?: number;
}

export function HistoryMenu({ theme, history, search, searchText, columns }: HistoryMenuProps) {
  const { stdout } = useStdout();
  useOverTheChat(true);
  const room = slashMenuInnerWidth(columns);
  const places = historySearchPlaces(history, search.query, searchText);
  // The head and the row of the keys are counted in the room of a menu already.
  const free = slashMenuRowBudget(stdout?.rows) - (listCardRows(theme, stdout?.rows) - 2);
  const { start, count } = slashMenuWindow(
    places.length,
    search.skip,
    menuRows(places.length, free),
  );
  return (
    <MenuFrame
      theme={theme}
      columns={columns}
      title="Your earlier messages"
      count={placeInList(start, count, places.length, search.query !== "")}
      hint={places.length === 0 ? "Enter keeps what you typed · Esc back" : CHOICE_HINT}
      isSearched
    >
      {places.length === 0 ? (
        <MarkedRow theme={theme} isMarked={false} words={nothingFound(search.query, room, true)} />
      ) : (
        places.slice(start, start + count).map((at, offset) => {
          const line = withHiddenKeys(history[at]!).replace(/\s+/gu, " ").trim();
          return (
            <MarkedRow
              key={at}
              theme={theme}
              isMarked={start + offset === search.skip}
              words={foundWords(
                cutToCells(aroundHit(line, search.query, room), room),
                search.query,
              )}
            />
          );
        })
      )}
    </MenuFrame>
  );
}
