/**
 * The message box while a page stands in the place of the chat: as high as before and at the same place, with what was written in it. It has
 * no cursor and hears no key.
 */
import { Box, Text } from "ink";
import { cutToCells } from "../../cell-width.js";
import { draftOnScreen, nameOnScreen } from "../../terminal-text-sanitizer.js";
import { isLowWindow } from "../page.js";
import type { WithTheme } from "../types.js";
import { toneColour } from "./surface/Words.js";
import { roomToWrite, WriteBox, type KeptMessage } from "./surface/WriteBox.js";

/** With one row of words: one empty row above it and its two hairlines. */
export const RESTING_ROWS = 4;

export function RestingBox({
  theme,
  columns,
  rows,
  height,
  words,
  kept,
  note,
}: WithTheme & {
  readonly columns: number;
  readonly rows: number;
  /** What the box took before the page came. */
  readonly height: number;
  readonly words: string;
  readonly kept: readonly KeptMessage[];
  /** What cannot wait: `Ctrl+C again leaves`. */
  readonly note?: string | undefined;
}) {
  const room = roomToWrite(columns);
  const lines = draftOnScreen(words)
    .split("\n")
    .slice(0, Math.max(1, height - 3 - kept.length));
  return (
    <Box height={height} flexShrink={0} overflow="hidden" flexDirection="column">
      <Box marginTop={1} flexDirection="column">
        <WriteBox
          theme={theme}
          columns={columns}
          isLow={isLowWindow(rows)}
          hasKeys={false}
          kept={kept}
          {...(note === undefined ? {} : { note, noteTone: "waits" as const })}
        >
          {lines.map((line, index) => (
            <Text key={index} color={toneColour(theme, "muted", undefined)} wrap="truncate-end">
              {line === "" ? " " : cutToCells(nameOnScreen(line), room)}
            </Text>
          ))}
        </WriteBox>
      </Box>
    </Box>
  );
}
