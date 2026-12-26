import { Box, Text } from "ink";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { cellWidth } from "../../cell-width.js";
import type { ChatFind, FindState } from "../chat-find.js";
import { usePickerInput } from "../picker-input.js";
import type { WithTheme } from "../types.js";

const LABEL = "Find in this chat: ";
const HINTS: Readonly<Record<FindState["result"], string>> = {
  "nothing asked": "Type what you look for \u00B7 Esc goes back",
  looking: "Looking \u2026 \u00B7 Esc goes back",
  found: "\u2191 further up \u00B7 \u2193 further down \u00B7 Esc stays here",
  only: "The only place \u00B7 Esc stays here",
  none: "Not found \u00B7 Esc goes back",
  folded: "Only in a part that is folded here \u00B7 Esc goes back, Ctrl+T then shows all",
  top: "Nothing further up \u00B7 \u2193 further down \u00B7 Esc stays here",
  end: "Nothing further down \u00B7 \u2191 further up \u00B7 Esc stays here",
};

/** The end of the words, where one writes, when they are longer than the row. */
function endOf(words: string, cells: number): string {
  let shown = [...words];
  while (shown.length > 0 && cellWidth(shown.join("")) > cells) shown = shown.slice(1);
  return shown.join("");
}

export interface FindBarProps extends WithTheme {
  readonly find: Pick<ChatFind, "subscribe" | "snapshot" | "type" | "next">;
  readonly columns: number;
  /** A message was begun: its first line stands below, and takes the row that the empty box has above it. */
  readonly holdsMessage: boolean;
  /** Pages the chat, as without the search. */
  readonly page: (direction: "up" | "down") => void;
  readonly onClose: () => void;
  /** A question waits behind the search and is a no when nobody answers it: after this long without a key (ms) it comes back. */
  readonly closesAfterMs?: number;
}

/** Stands in place of the message box while words are looked for, as high as the empty box, so that the chat stays where it is. */
export function FindBar({
  theme,
  find,
  columns,
  holdsMessage,
  page,
  onClose,
  closesAfterMs,
}: FindBarProps) {
  const keyAt = useRef(performance.now());
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (closesAfterMs === undefined) return undefined;
    const timer = setInterval(() => {
      if (performance.now() - keyAt.current >= closesAfterMs) close.current();
    }, 250);
    return () => clearInterval(timer);
  }, [closesAfterMs]);
  const { words, result } = useSyncExternalStore(find.subscribe, find.snapshot);
  usePickerInput((input, key, pasted) => {
    keyAt.current = performance.now();
    const now = find.snapshot().words;
    if (key.escape || (key.ctrl && input === "c")) {
      onClose();
      return "closed";
    }
    if (key.return || key.upArrow || (key.ctrl && input === "f")) find.next(true);
    else if (key.downArrow) find.next(false);
    else if (key.pageUp || key.pageDown) page(key.pageUp ? "up" : "down");
    else if (key.backspace || key.delete) find.type([...now].slice(0, -1).join(""));
    else if (key.ctrl && input === "u") find.type("");
    else if (!key.ctrl && !key.meta && input.length > 0)
      find.type(now + (pasted ? input.replace(/\s+/gu, " ") : input));
    return undefined;
  });
  const isMissing = result === "none" || result === "folded";
  return (
    <Box flexDirection="column" width={columns} marginTop={holdsMessage ? 0 : 1}>
      <Text color={theme.border} wrap="truncate-end">
        {"\u2500".repeat(Math.max(1, columns))}
      </Text>
      <Text wrap="truncate-end">
        <Text color={theme.accent} bold>
          {"\u276F "}
        </Text>
        <Text color={theme.muted}>{LABEL}</Text>
        <Text color={isMissing ? theme.warn : theme.text}>
          {endOf(words, Math.max(4, columns - LABEL.length - 4))}
        </Text>
        <Text color={theme.accent}>{"\u258D"}</Text>
      </Text>
      <Text color={theme.muted} wrap="truncate-end">{`  ${HINTS[result]}`}</Text>
    </Box>
  );
}
