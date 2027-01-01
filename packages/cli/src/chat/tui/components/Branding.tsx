import { homedir } from "node:os";
import path from "node:path";
import { memo, type ReactNode } from "react";
import { Box, Text } from "ink";
import { CARD_ROWS, CHATS_AT_START } from "../last-chats-card.js";
import { inRows, insideMargins, marginOf, surfaceEdge, windowAround } from "../page.js";
import { hasStartPage, rowsOfStart, STAR_GAP, starSize, type StartLook, type StartShow } from "../start-picture.js";
import { STAR_CELLS, type StarSize } from "../start-star.js";
import { readInEveryWindow, rolesOf, type TuiTheme } from "../theme.js";
import type { WithTheme } from "../types.js";
import { ALL_NEWS } from "../whats-new.js";
import { type StarPhase, StartStar } from "./StartStar.js";
import { foldWords } from "./surface/fold.js";
import { InWords } from "./surface/place.js";

export interface BrandingProps extends WithTheme {
  readonly branch?: string;
  /** The open folder. A chat on another computer has none here. */
  readonly cwd?: string;
  /** The name of a `/skin` in the place of Omega's own. */
  readonly name?: string;
  /** Beside the name, where the star with the version has left. */
  readonly version?: string;
  /** The model that answers. */
  readonly model?: string | undefined;
  /** The model answers in words only: it runs no tool and edits no file here. */
  readonly chatOnly?: boolean;
  /** What Omega does without asking. */
  readonly safety?: string;
  /** That line is known a moment later: its row is kept, so that the message box stays where it is. */
  readonly safetyComes?: boolean;
  /** What is new since the last start, one line each (whats-new.ts). */
  readonly news?: readonly string[];
  /** That usage data is sent and how to turn it off: once, on the first screen of a home that has not been told. */
  readonly notice?: string;
  /** The star beside the words, where the window has room for it. */
  readonly picture?: StartPicture;
  /** Below the words beside the star: the last chats of the folder. `true` keeps their rows until they are known. */
  readonly card?: ReactNode | true;
  /** They stand below the star and all words, over the whole page. */
  readonly isCardBelow?: boolean;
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
  /** In the full-screen chat: the words begin beside the first row of the star, and a window that has room shows the whole start. */
  readonly isOwnScreen?: boolean;
}

export const CHAT_ONLY_LINE = "This model can only talk: it runs nothing and changes no file.";

/** In the empty message box while Omega works for the first time in a chat. After that the box is empty then. */
export const WRITE_WHILE_IT_WORKS = "Write here";

/** In the empty message box while Omega waits. */
export const ASKS_WHAT_TO_DO = "What should we do?";

/** Behind it on a person's very first start. */
export const HOW_TO_LEAVE = " · /exit quits";

/** What a person may type who has never sent a message. */
export const FIRST_TRY = "Try: explain this project";
/** All of it in the box, where the window has room for the whole start: no row stands between that and the box. */
export const FIRST_ON_PAGE = `${ASKS_WHAT_TO_DO}   ${FIRST_TRY}${HOW_TO_LEAVE}`;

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
  return fromOutside(place);
}

/** A name without the signs that change a terminal. */
const fromOutside = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, "");

/** The first line of a chat: `Omega in shop, main`. */
export const Branding = memo(function Branding({
  theme,
  branch,
  cwd,
  name = "Omega",
  version,
  model,
  chatOnly = false,
  safety,
  safetyComes = false,
  news = [],
  notice,
  picture,
  card,
  isCardBelow = false,
  columns,
}: BrandingProps) {
  const isBareHome = cwd !== undefined && cwd !== "" && (branch === undefined || branch === "") && path.resolve(cwd) === path.resolve(homedir());
  const folderShown = isBareHome ? undefined : placeName(cwd, branch);
  const modelShown = model === undefined ? undefined : model === "none yet" ? "no model yet" : fromOutside(model);
  const place = [folderShown, modelShown].filter((part) => part !== undefined && part !== "").join(" · ") || undefined;
  const margin = marginOf(columns);
  const isOwnScreen = picture?.isOwnScreen === true;
  const size = picture === undefined || chatOnly ? undefined : starSize(picture.show, columns, picture.rows, isOwnScreen);
  const below = card === undefined || card === true || !isCardBelow ? null : <Box marginTop={1}>{card}</Box>;
  if (picture !== undefined && size !== undefined) {
    const isPage = isOwnScreen && hasStartPage(columns, picture.rows);
    const width = widthBeside(size, columns, isPage);
    const words = hasFacts(width) ? startFacts({ name: `${name} ${picture.version}`, cwd, branch, model, safety, news, width, isPage }) : startWords({ name: `${name} ${picture.version}`, place, hasFolder: folderShown !== undefined, safety, news, width });
    const isBeside = notice === undefined || noticeStandsBeside(size, columns, news, notice, isPage), later = noticeWords(isBeside ? notice : undefined, width);
    const star = (
      <StartStar
        look={picture.look}
        size={size}
        phase={picture.phase}
        isAtTop={isOwnScreen}
        gap={isPage ? PAGE_GAP : STAR_GAP}
        {...(picture.onRest === undefined ? {} : { onRest: picture.onRest })}
        wordRows={rowsOf(words)}
        laterRows={(later.length === 0 ? 0 : rowsOf(later) + moreForSafety(width)) + (card === undefined ? 0 : CARD_ROWS + 1)}
        words={(seconds) => (
          <Box flexDirection="column" width={width}>
            {[...words, ...later].map((word, index) => (
              <Box key={index} minHeight={word.rows} paddingLeft={word.label === undefined ? word.indent : 0}>
                {word.label === undefined ? null : (
                  <Box width={word.indent} flexShrink={0}>
                    <WokenText theme={theme} word={{ ...word, text: word.label, kind: "quiet" }} index={index} seconds={seconds} room={word.indent} isLight={picture.look !== "drawing" && picture.look.isLight} />
                  </Box>
                )}
                <WokenText theme={theme} word={word} index={index} seconds={seconds} room={Math.min(word.room ?? Infinity, width - word.indent)} from={word.label === undefined ? 0 : word.indent} isLight={picture.look !== "drawing" && picture.look.isLight} />
              </Box>
            ))}
            {/* As wide as a window whose words begin here: the parts find their edges by it. */}
            {card === undefined || card === true || isCardBelow ? null : (
              <Box marginTop={1}>
                <InWords columns={windowAround(roomForChats(size, columns, isPage))}>{card}</InWords>
              </Box>
            )}
          </Box>
        )}
      />
    );
    const edge = starEdge(columns, isPage);
    const placed = edge === 0 ? star : <Box marginLeft={edge}>{star}</Box>;
    if (isBeside && below === null) return placed;
    return (
      <Box flexDirection="column">
        {placed}
        {isBeside ? null : <Box marginTop={1} marginLeft={margin} width={insideMargins(columns)}><Text color={readInEveryWindow(theme.muted)} wrap="wrap">{notice}</Text></Box>}
        {below}
      </Box>
    );
  }
  const beside = [...(chatOnly ? [CHAT_ONLY_LINE] : []), ...(safety === undefined ? [] : [safety])];
  const alone = (
    <Box flexDirection="column" marginLeft={margin} width={insideMargins(columns)}>
      <Text color={readInEveryWindow(theme.muted)} wrap="truncate-end">
        <Text color={rolesOf(theme).accent} bold>{name}</Text>
        {version === undefined ? null : ` ${version}`}
        {folderShown === undefined ? (modelShown === undefined ? null : ` · ${modelShown}`) : ` in ${place}`}
      </Text>
      {beside.map((line) => (
        <Text key={line} color={readInEveryWindow(theme.muted)} wrap="wrap">
          {inRows(line, insideMargins(columns))}
        </Text>
      ))}
      {safety === undefined && safetyComes ? <Text> </Text> : null}
      {news.length > 0 ? <News theme={theme} lines={news} /> : null}
      {notice === undefined ? null : <Box marginTop={news.length > 0 ? 1 : 0}><Text color={readInEveryWindow(theme.muted)} wrap="wrap">{notice}</Text></Box>}
    </Box>
  );
  return below === null ? alone : <Box flexDirection="column">{alone}{below}</Box>;
});

/** No line beside the star is wider: an eye finds the next one. */
const WORDS_AT_MOST = 60;
/** From this width on the words beside the star are facts in two columns, and the last chats have room below them. */
const FACTS_FROM = 54;
/** Where the second column begins. */
const FACT_AT = 12;
/** The picture of the star has so many free columns at its left: with them it begins where the page does. */
const STAR_AIR = 2;
/** On the whole start the star stands a little further out, and the words a little further from it. */
const [PAGE_AIR, PAGE_GAP] = [4, 4] as const;
/** There the facts have so many columns, that an eye finds the next row. */
const PAGE_FACT_ROOM = 50;
export const starEdge = (columns: number, isPage = false): number => Math.max(0, surfaceEdge(columns) - (isPage ? PAGE_AIR : STAR_AIR));

const hasFacts = (width: number): boolean => width >= FACTS_FROM;

interface StartWord {
  readonly text: string;
  readonly kind: "name" | "text" | "quiet";
  /** Rows that are kept for it from the first picture on. */
  readonly rows: number;
  /** The column where it begins. */
  readonly indent: number;
  /** The columns that it takes at the most. */
  readonly room?: number;
  /** In the column before it, what the fact is about. */
  readonly label?: string;
  /** So many first letters of a name are the name itself; behind it stands the version. */
  readonly lead?: number | undefined;
}

const word = (text: string, kind: StartWord["kind"], rows = 1, indent = 0): StartWord => ({ text, kind, rows, indent });
const rowsOf = (words: readonly StartWord[]): number => words.reduce((rows, { rows: own }) => rows + own, 0);

/** That usage data is sent. Only the chat itself knows whether it has to be said, so it comes with the chat and not with the first picture. */
const noticeWords = (notice: string | undefined, width: number): readonly StartWord[] =>
  notice === undefined ? []
  : hasFacts(width) ? [
      { ...word(notice.replace(SENDS, "").replace(/\n/gu, " "), "text", Math.ceil(notice.length / (width - FACT_AT)), FACT_AT), label: SENDS.test(notice) ? "Sends" : "" },
    ]
  : [word("", "quiet"), ...notice.split("\n").map((line) => word(line, "quiet", Math.ceil(line.length / width)))];
const SENDS = /^It sends /u;

/** The columns from the left edge of the window to the words beside the star. */
const wordsBegin = (size: StarSize, columns: number, isPage: boolean): number =>
  starEdge(columns, isPage) + STAR_CELLS[size].columns + (isPage ? PAGE_GAP : STAR_GAP);

function widthBeside(size: StarSize, columns: number, isPage = false): number {
  const star = wordsBegin(size, columns, isPage);
  // The facts end where all words of the chat end.
  const facts = marginOf(columns) + insideMargins(columns) - star; // counted from the left edge of the window
  return hasFacts(facts) ? facts : Math.min(WORDS_AT_MOST, columns - star);
}

/** The last chats end there at every width: their days stand at the right. */
const roomForChats = (size: StarSize, columns: number, isPage = false): number =>
  Math.min(widthBeside(size, columns, isPage), Math.max(1, marginOf(columns) + insideMargins(columns) - wordsBegin(size, columns, isPage)));

/** Whether the last chats have room beside the star, under the words that stand there in any case. */
export function cardFitsBeside(size: StarSize | undefined, columns: number, news: readonly string[]): boolean {
  if (size === undefined) return false;
  const width = widthBeside(size, columns);
  if (!hasFacts(width)) return false;
  const words = startFacts({ name: "Omega", cwd: "/here", branch: undefined, model: undefined, safety: undefined, news, width });
  return rowsOf(words) + 1 + CARD_ROWS <= STAR_CELLS[size].rows;
}

/** In fewer columns a chat has no room beside its day. */
const CHATS_FROM = 40;
/** The empty row above the last chats, their title, the row that leads to all of them, the keys. */
const ROWS_AROUND_CHATS = 4;
/** The row over the message box and the empty one above it: neither is there when the last chats are. */
const ROWS_OF_THE_HINT = 2;
/** For fewer than these the row over the message box says it as well. */
const FEWEST_CHATS = 2;

/**
 * Where the last chats stand in the full-screen start, and how many: as many as have room below the words that stand there in any case, so
 * that neither the message box nor the rows below it move. The first screen and the chat ask here with the same window.
 */
export function chatsAtStart({ size, columns, rows, news, notice }: {
  readonly size: StarSize | undefined; readonly columns: number; readonly rows: number; readonly news: readonly string[]; readonly notice?: string | undefined;
}): { readonly place: "beside" | "below" | "row"; readonly chats: number; readonly isAiry: boolean } {
  if (size !== undefined && hasStartPage(columns, rows)) return { place: "beside", chats: CHATS_AT_START, isAiry: true };
  const width = size === undefined ? 0 : widthBeside(size, columns);
  const isBeside = size !== undefined && roomForChats(size, columns) >= CHATS_FROM;
  const words = hasFacts(width)
    ? startFacts({ name: "Omega", cwd: "/here", branch: undefined, model: undefined, safety: undefined, news, width })
    : startWords({ name: "Omega", place: "here", safety: undefined, news, width: Math.max(1, isBeside ? width : insideMargins(columns)) });
  const rowsOfNotice = notice === undefined ? 0 : NOTICE_ROWS_BELOW;
  const used = size !== undefined && !isBeside ? STAR_CELLS[size].rows : rowsOf(words);
  const chats = Math.min(CHATS_AT_START, rowsOfStart(size, columns, rows) + ROWS_OF_THE_HINT - used - rowsOfNotice - ROWS_AROUND_CHATS);
  if (columns < CHATS_FROM + 10 || chats < FEWEST_CHATS) return { place: "row", chats: 0, isAiry: false };
  return { place: isBeside ? "beside" : "below", chats, isAiry: false };
}

/** The usual line about safety is so long. It is not known yet when the place of the notice is chosen. */
const SAFETY_LENGTH = 86;
/** Rows that it takes beside the star over the two that are kept for it. */
const moreForSafety = (width: number): number => hasFacts(width) ? 0 : Math.max(0, Math.ceil(SAFETY_LENGTH / width) - 2);
/** Rows that the notice takes below the star. */
export const NOTICE_ROWS_BELOW = 3;

/** Whether the notice has room beside the star, under the other words. Else it stands below: neither the star nor a word that a person sees already gives way. */
export function noticeStandsBeside(size: StarSize, columns: number, news: readonly string[], notice: string, isPage = false): boolean {
  const width = widthBeside(size, columns, isPage);
  const words = hasFacts(width)
    ? startFacts({ name: "Omega", cwd: "/here", branch: undefined, model: undefined, safety: undefined, news, width, isPage })
    : startWords({ name: "Omega", place: "here", safety: undefined, news, width });
  return rowsOf(words) + moreForSafety(width) + rowsOf(noticeWords(notice, width)) <= STAR_CELLS[size].rows;
}

/** The words beside the star, from the first picture on in their final places. */
function startWords({ name, place, hasFolder = true, safety, news, width }: {
  readonly name: string; readonly place: string | undefined; readonly hasFolder?: boolean; readonly safety: string | undefined; readonly news: readonly string[]; readonly width: number;
}): readonly StartWord[] {
  return [
    { ...word(name, "name"), lead: name.lastIndexOf(" ") },
    ...(place === undefined ? [] : [word(!hasFolder || place.startsWith("your home folder") ? place : `in ${place}`, "quiet")]),
    word(safety ?? "", "quiet", 2), // it comes a moment later, and its usual sentence is 86 long
    ...(news.length === 0
      ? []
      : [word("", "quiet"), word("New", "name"), ...news.map((line) => word(line, "text", Math.ceil(line.length / (width - 2)), 2)), word(ALL_NEWS, "quiet")]),
  ];
}

/** What a chat does without asking, as the sentence says it (start-safety-line.ts): its first words name the level. */
const LEVELS: readonly (readonly [begins: RegExp, label: string])[] = [
  [/^(?:It|Omega) asks (?=before )/u, "Asks first"],
  [/^(?:It|Omega) edits files (?=without asking)/u, "Edits files"],
  [/^(?:It|Omega) only reads (?=and plans)/u, "Only reads"],
  [/^(?:It|Omega) rarely asks: (?=it )/u, "Rarely asks"],
];
/** So long is the usual sentence behind its label. */
const ASKS_FIRST_LENGTH = 77;
/** Behind its label the sentence begins with what one does, and a single one has no full stop. */
const asFact = (sentence: string): string => {
  const fact = sentence.replace(/^before it edits files(?= and)/u, "before changing files");
  return /[.!?] /u.test(fact) ? fact : fact.replace(/\.$/u, "");
};

/** The same as facts in two columns, where the star leaves room for them. */
function startFacts({ name, cwd, branch, model, safety, news, width, isPage = false }: {
  readonly name: string; readonly cwd: string | undefined; readonly branch: string | undefined; /** Undefined while it is not known. */ readonly model: string | undefined;
  readonly safety: string | undefined; readonly news: readonly string[]; readonly width: number; readonly isPage?: boolean;
}): readonly StartWord[] {
  const room = Math.min(isPage ? PAGE_FACT_ROOM : Infinity, width - FACT_AT);
  const fact = (label: string, text: string, more: Partial<StartWord> = {}): StartWord => ({
    label, text, kind: "text", indent: FACT_AT, room, rows: Math.max(1, Math.ceil(text.length / room)), ...more,
  });
  const isBareHome = cwd !== undefined && cwd !== "" && (branch === undefined || branch === "") && path.resolve(cwd) === path.resolve(homedir());
  const folder = isBareHome ? "" : (placeName(cwd) ?? "");
  const [begins, level] = LEVELS.find(([begins]) => begins.test(safety ?? "")) ?? [/^/u, "Allowed"];
  return [
    { ...word(name, "name"), lead: name.lastIndexOf(" ") },
    word("", "quiet"),
    ...(folder === "" ? [] : [fact("Folder", `${folder}${branch === undefined || branch === "" ? "" : `, branch ${fromOutside(branch)}`}`, { rows: 1 })]),
    fact("Model", model === undefined ? "" : fromOutside(model)),
    // It comes a moment later: its rows are kept.
    safety === undefined
      ? fact("", "", { rows: Math.ceil(ASKS_FIRST_LENGTH / room) })
      : fact(level, asFact(safety.replace(begins, "")), { rows: Math.max(Math.ceil(ASKS_FIRST_LENGTH / room), Math.ceil((safety.length - 10) / room)) }),
    ...news.map((line, index) => fact(index === 0 ? "New" : "", line)),
    ...(news.length === 0 ? [] : [fact("", ALL_NEWS, { kind: "quiet" })]),
  ];
}

/** When the light reaches the first letter, how long it takes from one to the next, and from one line to the next. */
const WAKES_AT = 1.02, LETTER_S = 0.013, LINE_S = 0.055, CREST = 7;

/** A text in rows that all have its colour; a name is one row. */
function Rows({ text, room, look, isName }: { readonly text: string; readonly room: number; readonly look: { readonly color: string; readonly bold?: boolean }; readonly isName: boolean }) {
  if (isName || text.length <= room) return <Text {...look} wrap="truncate-end">{text}</Text>;
  return (
    <Box flexDirection="column">
      {foldWords(text, room).map((row, index) => (
        <Text key={index} {...look} wrap="truncate-end">{row.map((part) => part.text).join("")}</Text>
      ))}
    </Box>
  );
}

const ownLook = (theme: TuiTheme, kind: StartWord["kind"]): { readonly color: string; readonly bold?: boolean } =>
  kind === "quiet" ? { color: readInEveryWindow(theme.muted) }
  : { color: theme.text, bold: kind === "name" };

/** A line that the light of the arriving star runs over: before it quiet but readable, then a bright crest, then as it stays. */
function WokenText({ theme, word, index, seconds, isLight, room, from = 0 }: WithTheme & {
  /** Letters that stand before it in its row. */ readonly from?: number; readonly word: StartWord; readonly index: number; readonly seconds: number; readonly isLight: boolean; /** A line that needs two rows wakes as a whole. */ readonly room: number;
}) {
  const quiet = readInEveryWindow(theme.muted);
  const own = ownLook(theme, word.kind);
  const reached = Math.floor((seconds - WAKES_AT - index * LINE_S) / LETTER_S) - from;
  if (reached <= 0) return <Rows text={word.text} room={room} look={{ color: quiet }} isName={word.kind === "name"} />;
  if (reached >= word.text.length + CREST) {
    if (word.lead === undefined) return <Rows text={word.text} room={room} look={own} isName={word.kind === "name"} />;
    return (
      <Text color={quiet} wrap="truncate-end">
        <Text color={rolesOf(theme).accent} bold>{word.text.slice(0, word.lead)}</Text>
        {word.text.slice(word.lead)}
      </Text>
    );
  }
  const letters = [...word.text];
  if (reached >= letters.length + CREST || (letters.length > room && reached >= room)) {
    if (word.lead === undefined) return <Rows text={word.text} room={room} look={own} isName={word.kind === "name"} />;
    return (
      <Text color={quiet} wrap="truncate-end">
        <Text color={rolesOf(theme).accent} bold>{word.text.slice(0, word.lead)}</Text>
        {word.text.slice(word.lead)}
      </Text>
    );
  }
  if (reached <= 0 || letters.length > room) return <Rows text={word.text} room={room} look={{ color: quiet }} isName={word.kind === "name"} />;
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
  /** Of the window: the row begins where all words do. */
  readonly columns?: number | undefined;
}

/** Between the header and the message box, until the first message: what to type at the very first start, later the last chat. */
export function StartGap({ theme, isFirst, lastChat, mayHaveLastChat = false, columns }: StartGapProps) {
  const row = isFirst ? FIRST_TRY : (lastChat ?? (mayHaveLastChat ? " " : undefined));
  return (
    <Box marginTop={1} marginLeft={marginOf(columns ?? 80)} flexDirection="column">
      {row === undefined ? null : <Text color={readInEveryWindow(theme.muted)} wrap="truncate-end">{row}</Text>}
    </Box>
  );
}

/** The rows of the last chats over the message box, until they are known, so that the box stays where it is. */
export const CardGap = () => <Box height={CARD_ROWS + 1} flexShrink={0} />;
