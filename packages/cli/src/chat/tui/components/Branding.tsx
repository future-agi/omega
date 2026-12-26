import { homedir } from "node:os";
import path from "node:path";
import { memo } from "react";
import { Box, Text } from "ink";
import { pageColumns } from "../page.js";
import { STAR_GAP, starSize, type StartLook, type StartShow } from "../start-picture.js";
import { STAR_CELLS } from "../start-star.js";
import { readInEveryWindow } from "../theme.js";
import type { WithTheme } from "../types.js";
import { ALL_NEWS } from "../whats-new.js";
import { type StarPhase, StartStar } from "./StartStar.js";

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
  /** The star beside the words, where the window has room for it. */
  readonly picture?: StartPicture;
  readonly columns: number;
}

export interface StartPicture {
  readonly look: StartLook;
  readonly show: StartShow;
  readonly phase: StarPhase;
  /** Called when the motion is over: by itself, for a key, or because the terminal is too slow. */
  readonly onRest?: () => void;
  readonly version: string;
  /** The height of the window. */
  readonly rows: number;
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
  picture,
  columns,
}: BrandingProps) {
  const place = placeName(cwd, branch);
  const size = picture === undefined || chatOnly ? undefined : starSize(picture.show, columns, picture.rows);
  if (picture !== undefined && size !== undefined) {
    const width = Math.min(WORDS_AT_MOST, columns - STAR_CELLS[size].columns - STAR_GAP);
    const words = startWords({ name: `${name} ${picture.version}`, place, safety, news, width });
    return (
      <StartStar
        look={picture.look}
        size={size}
        phase={picture.phase}
        {...(picture.onRest === undefined ? {} : { onRest: picture.onRest })}
        wordRows={words.reduce((rows, word) => rows + word.rows, 0)}
        words={(seconds) => (
          <Box flexDirection="column" width={width}>
            {words.map((word, index) => (
              <Box key={index} minHeight={word.rows} paddingLeft={word.indent}>
                <WokenText theme={theme} word={word} index={index} seconds={seconds} room={width - word.indent} isLight={picture.look !== "drawing" && picture.look.isLight} />
              </Box>
            ))}
          </Box>
        )}
      />
    );
  }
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

/** No line beside the star is wider: an eye finds the next one. */
const WORDS_AT_MOST = 60;

interface StartWord {
  readonly text: string;
  readonly kind: "name" | "text" | "quiet";
  /** Rows that are kept for it from the first picture on. */
  readonly rows: number;
  readonly indent: number;
}

/** The words beside the star, from the first picture on in their final places. */
function startWords({ name, place, safety, news, width }: {
  readonly name: string; readonly place: string | undefined; readonly safety: string | undefined; readonly news: readonly string[]; readonly width: number;
}): readonly StartWord[] {
  const word = (text: string, kind: StartWord["kind"], rows = 1, indent = 0): StartWord => ({ text, kind, rows, indent });
  return [
    word(name, "name"),
    ...(place === undefined ? [] : [word(`in ${place}`, "quiet")]),
    word(safety ?? "", "quiet", 2), // it comes a moment later, and its usual sentence is 86 long
    ...(news.length === 0
      ? []
      : [word("", "quiet"), word("New", "name"), ...news.map((line) => word(line, "text", Math.ceil(line.length / (width - 2)), 2)), word(ALL_NEWS, "quiet")]),
  ];
}

/** When the light reaches the first letter, how long it takes from one to the next, and from one line to the next. */
const WAKES_AT = 1.02, LETTER_S = 0.013, LINE_S = 0.055, CREST = 7;

/** A line that the light of the arriving star runs over: before it quiet but readable, then a bright crest, then as it stays. */
function WokenText({ theme, word, index, seconds, isLight, room }: WithTheme & {
  readonly word: StartWord; readonly index: number; readonly seconds: number; readonly isLight: boolean; /** A line that needs two rows wakes as a whole. */ readonly room: number;
}) {
  const quiet = readInEveryWindow(theme.muted);
  const own = word.kind === "quiet" ? { color: quiet } : { color: theme.text, bold: word.kind === "name" };
  const letters = [...word.text];
  const reached = Math.floor((seconds - WAKES_AT - index * LINE_S) / LETTER_S);
  if (reached >= letters.length + CREST || (letters.length > room && reached >= room)) {
    return <Text {...own} wrap={word.kind === "name" ? "truncate-end" : "wrap"}>{word.text}</Text>;
  }
  if (reached <= 0 || letters.length > room) return <Text color={quiet} wrap={word.kind === "name" ? "truncate-end" : "wrap"}>{word.text}</Text>;
  const woken = Math.max(0, reached - CREST), crest = Math.max(0, reached);
  return (
    <Text wrap={word.kind === "name" ? "truncate-end" : "wrap"}>
      <Text {...own}>{letters.slice(0, woken).join("")}</Text>
      <Text color={isLight ? "#6b33f2" : "#ccccff"} bold={word.kind === "name"}>{letters.slice(woken, crest).join("")}</Text>
      <Text color={quiet}>{letters.slice(crest).join("")}</Text>
    </Text>
  );
}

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
