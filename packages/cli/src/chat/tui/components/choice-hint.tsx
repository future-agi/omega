/**
 * The one hint of every screen that is chosen from, and the mark of its chosen line. Up and Down move, Enter takes the marked line, Esc
 * goes back: that is enough everywhere, so it is said in one way and at most once on a screen. Keys that people know from before still
 * work; they stand on `/keys` and in no hint.
 */
import { Text } from "ink";
import type { WithTheme } from "../types.js";

/** Below a list, a menu, a card or a board. */
export const CHOICE_HINT = "Enter chooses · Esc back";

/** Above the message box while it holds a command that takes words. */
export const SEND_HINT = "Enter sends · Esc back";

/** Below a field that is typed or pasted into. */
export const FIELD_HINT = "Enter saves · Esc back";

/** Below a page that is read. */
export const PAGE_HINT = "Esc back";

/** Below the lines of a list that does not fit: how many it has besides the ones on the screen, and what brings one there. */
export const moreInList = (count: number, how = "type a name"): string => `${count} more · ${how} to find one`;

/** In front of the chosen line. Seen without colour too; as wide as {@link UNMARKED}. */
export const MARKED = "❯ ";
export const UNMARKED = "  ";

export const markOf = (isChosen: boolean): string => (isChosen ? MARKED : UNMARKED);

/** {@link CHOICE_HINT} as a line of its own. `text` only where the screen has no line to choose, such as a page that is read. */
export function ChoiceHint({ theme, text = CHOICE_HINT }: WithTheme & { readonly text?: string }) {
  return (
    <Text color={theme.dim} wrap="truncate-end">
      {text}
    </Text>
  );
}
