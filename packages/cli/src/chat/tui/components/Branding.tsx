import { homedir } from "node:os";
import path from "node:path";
import { memo } from "react";
import { Box, Text } from "ink";
import { pageColumns } from "../page.js";
import { readInEveryWindow } from "../theme.js";
import type { WithTheme } from "../types.js";
import { ALL_NEWS } from "../whats-new.js";

export interface BrandingProps extends WithTheme {
  readonly branch?: string;
  /** The open folder. A chat on another computer has none here. */
  readonly cwd?: string;
  /** The name of a `/skin` in the place of Omega's own. */
  readonly name?: string;
  /** The model answers in words only: it runs no tool and edits no file here. */
  readonly chatOnly?: boolean;
  /** What Omega does without asking. */
  readonly safety?: string;
  /** That line is known a moment later: its row is kept, so that the message box stays where it is. */
  readonly safetyComes?: boolean;
  /** What is new since the last start, one line each (whats-new.ts). */
  readonly news?: readonly string[];
  readonly columns: number;
}

export const CHAT_ONLY_LINE = "This model can only talk: it runs nothing and changes no file.";

/** In the empty message box while Omega works for the first time in a chat. After that the box is empty then. */
export const WRITE_WHILE_IT_WORKS = "Write here, it goes out after this";

/** In the empty message box while Omega waits. */
export const ASKS_WHAT_TO_DO = "What should we do?";

/** Behind it on a person's very first start. */
export const HOW_TO_LEAVE = " · /exit leaves";

/** What a person may type who has never sent a message. */
export const FIRST_TRY = "Try: explain this project";

/** `shop, main`: the folder by its name, as people say it, and the branch. */
export function placeName(
  cwd: string | undefined,
  branch?: string,
  home: string = homedir(),
  { basename, resolve }: Pick<typeof path, "basename" | "resolve"> = path,
): string | undefined {
  if (cwd === undefined || cwd === "") return undefined;
  const folder = resolve(cwd) === resolve(home) ? "your home folder" : basename(cwd) || cwd;
  const place = branch === undefined || branch === "" ? folder : `${folder}, ${branch}`;
  return place.replace(/[\p{Cc}\p{Cf}]/gu, "");
}

/** The first line of a chat: `Omega in shop, main`. */
export const Branding = memo(function Branding({
  theme,
  branch,
  cwd,
  name = "Omega",
  chatOnly = false,
  safety,
  safetyComes = false,
  news = [],
  columns,
}: BrandingProps) {
  const place = placeName(cwd, branch);
  const beside = [...(chatOnly ? [CHAT_ONLY_LINE] : []), ...(safety === undefined ? [] : [safety])];
  return (
    <Box flexDirection="column" width={pageColumns(columns)}>
      <Text color={theme.text} wrap="truncate-end">
        {place === undefined ? name : `${name} in ${place}`}
      </Text>
      {beside.map((line) => (
        <Text key={line} color={readInEveryWindow(theme.muted)} wrap="wrap">
          {line}
        </Text>
      ))}
      {safety === undefined && safetyComes ? <Text> </Text> : null}
      {news.length > 0 ? <News theme={theme} lines={news} /> : null}
    </Box>
  );
});

/** Below the first lines, at the first start after an update: what a person notices in this version. */
function News({ theme, lines }: WithTheme & { readonly lines: readonly string[] }) {
  return (
    <Box marginTop={1} flexDirection="column">
      <Text color={theme.text} bold>
        New
      </Text>
      {lines.map((line) => (
        <Box key={line} paddingLeft={2}>
          <Text color={theme.text} wrap="wrap">
            {line}
          </Text>
        </Box>
      ))}
      <Text color={readInEveryWindow(theme.muted)} wrap="truncate-end">
        {ALL_NEWS}
      </Text>
    </Box>
  );
}

export interface StartGapProps extends WithTheme {
  readonly isFirst: boolean;
  /** The chat this folder was left with (last-chat.ts). It is known a moment later: its row is kept, so that the message box stays. */
  readonly lastChat?: string | undefined;
  readonly mayHaveLastChat?: boolean;
}

/** Between the header and the message box, until the first message: what to type at the very first start, later the last chat. */
export function StartGap({ theme, isFirst, lastChat, mayHaveLastChat = false }: StartGapProps) {
  const row = isFirst ? FIRST_TRY : (lastChat ?? (mayHaveLastChat ? " " : undefined));
  return (
    <Box marginTop={1} flexDirection="column">
      {row === undefined ? null : <Text color={readInEveryWindow(theme.muted)} wrap="truncate-end">{row}</Text>}
    </Box>
  );
}
