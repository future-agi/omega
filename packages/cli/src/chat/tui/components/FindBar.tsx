import { Box, Text } from "ink";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { cellWidth } from "../../cell-width.js";
import type { ChatFind, FindState } from "../chat-find.js";
import { usePickerInput } from "../picker-input.js";
import { insideMargins } from "../page.js";
import type { WithTheme } from "../types.js";
import { HintRow, Surface, toneColour } from "./surface/index.js";

/** As in the message box. */
const CURSOR_GLYPH = "\u258D";
/** The same words wherever Ctrl+F finds something: here, and in the reader of the whole chat (TranscriptPager.tsx). */
export const FIND_LABEL = "Find in this chat: ";
const HINTS: Readonly<Record<FindState["result"], string>> = {
  "nothing asked": "Type what you look for \u00B7 Esc goes back",
  looking: "Looking \u2026 \u00B7 Esc goes back",
  found: "Up: further up \u00B7 Down: further down \u00B7 Esc stays here",
  only: "The only place \u00B7 Esc stays here",
  none: "Not found \u00B7 Esc goes back",
  folded: "Only in a part that is folded here \u00B7 Esc goes back, Ctrl+T then shows all",
  top: "Nothing further up \u00B7 Down: further down \u00B7 Esc stays here",
  end: "Nothing further down \u00B7 Up: further up \u00B7 Esc stays here",
};

/** After a chat was opened again: what was said before stands in the reader only. */
const NOT_HERE = {
  hints: ["Not in what stands here", "Enter looks in the whole chat", "Esc goes back"],
  short: ["Enter looks in the whole chat", "Esc goes back"],
};

/** The same for a window that has no room for them. */
const SHORT_HINTS: Partial<Readonly<Record<FindState["result"], string>>> = {
  "nothing asked": "Type words \u00B7 Esc goes back",
  found: "Up, Down: next \u00B7 Esc stays here",
  folded: "In a folded part \u00B7 Esc goes back",
  top: "Nothing further up \u00B7 Esc stays here",
  end: "No more below \u00B7 Esc stays here",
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
  /** Not all of the chat stands here: looks for the words in the whole of it. */
  readonly onWholeChat?: ((words: string) => void) | undefined;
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
  onWholeChat,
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
    if (key.return && find.snapshot().result === "none" && onWholeChat !== undefined) {
      onWholeChat(now);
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
  const inBox = (tone: "bright" | "muted" | "waits" | "omega") => toneColour(theme, tone, "box");
  return (
    <Box flexDirection="column" marginTop={holdsMessage ? 1 : 0}>
      <Surface
        theme={theme}
        columns={columns}
        fill="box"
        isTight
        hasEdges={!holdsMessage}
        hasKeys={!holdsMessage}
      >
        <Text wrap="truncate-end">
          <Text color={inBox("muted")}>{FIND_LABEL}</Text>
          <Text color={inBox(isMissing ? "waits" : "bright")}>
            {endOf(words, Math.max(4, insideMargins(columns) - FIND_LABEL.length - 4))}
          </Text>
          <Text color={inBox("omega")}>{CURSOR_GLYPH}</Text>
        </Text>
        <HintRow
          theme={theme}
          {...(result === "none" && onWholeChat !== undefined
            ? NOT_HERE
            : { hints: [HINTS[result]], short: [SHORT_HINTS[result] ?? HINTS[result]] })}
        />
      </Surface>
    </Box>
  );
}
