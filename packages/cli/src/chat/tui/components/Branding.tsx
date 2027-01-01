import { homedir } from "node:os";
import path from "node:path";
import { memo, type ReactNode } from "react";
import { Box, Text } from "ink";
import { CARD_ROWS, CHATS_AT_START } from "../last-chats-card.js";
import { inRows, insideMargins, marginOf, windowAround } from "../page.js";
import { hasStartPage, rowsOfStart, STAR_GAP, starSize, type StartLook } from "../start-picture.js";
import { STAR_CELLS, type StarSize } from "../start-star.js";
import { readInEveryWindow, rolesOf, type TuiTheme } from "../theme.js";
import type { WithTheme } from "../types.js";
import { ALL_NEWS } from "../whats-new.js";
import { type StarPhase, StartStar } from "./StartStar.js";
import { foldWords } from "./surface/fold.js";
import { InWords } from "./surface/place.js";
import { mixed } from "./surface/Words.js";
import type { ServerNow } from "../../server-state.js"; // only the type: the first screen loads this file
import { wholeParts } from "./surface/WriteBox.js";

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
  /** `3 MCP servers connected`: known a moment after the start. */
  readonly mcp?: string | undefined;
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
  readonly phase: StarPhase;
  /** Called when the motion is over: by itself, for a key, or because the terminal is too slow. */
  readonly onRest?: () => void;
  readonly version: string;
  /** The height of the window. */
  readonly rows: number;
}

export const CHAT_ONLY_LINE = "This model can only talk: it runs nothing and changes no file.";

/** In the empty message box while Omega works for the first time in a chat. After that the box is empty then. */
export const WRITE_WHILE_IT_WORKS = "Write here";

/** In the empty message box while Omega waits. */
export const ASKS_WHAT_TO_DO = "Ask anything…";

/** The same for a person who has never sent a message, with something to begin with. */
export const FIRST_TRY = `${ASKS_WHAT_TO_DO} try "explain this codebase"`;

/** Below the first words of a start: the three things that lead to all others. In a narrow place the last ones give way. */
export const START_KEYS = "? shortcuts · /help · shift+tab mode";
const MAKER = "Future AGI";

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

/** `3 MCP servers connected`, of those that are on; undefined where there is none. */
export function serversAtStart(servers: readonly Pick<ServerNow, "state">[] | undefined): string | undefined {
  const on = (servers ?? []).filter(({ state }) => state !== "off");
  if (on.length === 0) return undefined;
  const working = on.filter(({ state }) => state === "works").length;
  const all = `${on.length} MCP server${on.length === 1 ? "" : "s"}`;
  if (working === on.length) return `${all} connected`;
  return on.some(({ state }) => state === "connecting") ? `connecting ${all}` : `${working} of ${all} connected`;
}

/** The first line of a chat: `Omega in shop, main`. */
export const Branding = memo(function Branding({
  theme,
  branch,
  cwd,
  name = "Omega",
  version,
  model,
  mcp,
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
  const size = picture === undefined || chatOnly ? undefined : starSize(columns, picture.rows);
  const below = card === undefined || card === true || !isCardBelow ? null : <Box marginTop={1}>{card}</Box>;
  if (picture !== undefined && size !== undefined) {
    const width = widthBeside(size, columns);
    const hasCard = card !== undefined && !isCardBelow;
    const isTight = needsRows(size, columns, news);
    const words = startWords({ name, version: picture.version, folder: isBareHome ? undefined : placeName(cwd), branch, model: modelShown, mcp, width, hasKeys: !hasCard, isTight });
    const isBeside = notice === undefined || noticeStandsBeside(size, columns, news, notice);
    const later = laterWords({ safety, safetyComes, news, notice: isBeside ? notice : undefined, width, isTight });
    // Where that line comes, the sentence about usage data can come as well: the words stand from the first picture on where they will stand then.
    const mayCome = safetyComes && size === "small" && notice === undefined ? (isTight ? 2 : NOTICE_ROWS_BELOW) : 0;
    const isLight = picture.look !== "drawing" && picture.look.isLight;
    const star = (
      <StartStar
        look={picture.look}
        size={size}
        phase={picture.phase}
        gap={GAP[size]}
        {...(picture.onRest === undefined ? {} : { onRest: picture.onRest })}
        wordRows={rowsOf(words)}
        laterRows={rowsOf(later) + mayCome + (hasCard ? CARD_ROWS + 1 : 0)}
        words={(seconds) => (
          <Box flexDirection="column" width={width}>
            {[...words, ...later].map((word, index) => (
              <Box key={index} minHeight={word.rows} paddingLeft={word.indent}>
                <WokenText theme={theme} word={word} index={index} seconds={seconds} room={width - word.indent} isLight={isLight} />
              </Box>
            ))}
            {/* As wide as a window whose words begin here: the parts find their edges by it. */}
            {card === undefined || card === true || isCardBelow ? null : (
              <Box marginTop={1}>
                <InWords columns={windowAround(roomForChats(size, columns))}>{card}</InWords>
              </Box>
            )}
          </Box>
        )}
      />
    );
    const edge = starEdge(size, columns);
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
      <Text wrap="truncate-end">
        <Text color={rolesOf(theme).brightOnPage} bold>{name}</Text>
        <Text color={readInEveryWindow(theme.muted)}>
          {version === undefined ? null : ` v${version}`}
          {folderShown === undefined ? (modelShown === undefined ? null : ` · ${modelShown}`) : ` in ${place}`}
        </Text>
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

/** Free columns between the star and the words. */
const GAP: Readonly<Record<StarSize, number>> = { large: STAR_GAP + 1, small: STAR_GAP };
/**
 * The star and so many columns of words are one picture, and that stands in the middle of the window. It does not hang on what the words are,
 * so nothing moves when more of them come. The longest line that Omega itself says at a start has room in it.
 */
const WORDS_IN_THE_PICTURE = 48;
export const starEdge = (size: StarSize, columns: number): number =>
  Math.max(0, (columns - STAR_CELLS[size].columns - GAP[size] - WORDS_IN_THE_PICTURE) >> 1);

interface StartWord {
  readonly text: string;
  /** `maker`: in the colours of the star. */
  readonly kind: "name" | "maker" | "text" | "quiet";
  /** Rows that are kept for it from the first picture on. */
  readonly rows: number;
  /** The column where it begins. */
  readonly indent: number;
  /** So many first letters of a name are the name itself; behind it stands the version. */
  readonly lead?: number | undefined;
}

const word = (text: string, kind: StartWord["kind"], rows = 1, indent = 0): StartWord => ({ text, kind, rows, indent });
const rowsOf = (words: readonly StartWord[]): number => words.reduce((rows, { rows: own }) => rows + own, 0);
const NO_WORDS = word("", "quiet");
/** A sentence in as many rows as it needs at most, foldWords breaks it between words. */
const sentence = (text: string, kind: StartWord["kind"], width: number, indent = 0): StartWord =>
  word(text, kind, Math.max(1, foldWords(text, Math.max(1, width - indent)).length), indent);

/** The columns from the left edge of the window to the words beside the star. */
const wordsBegin = (size: StarSize, columns: number): number =>
  starEdge(size, columns) + STAR_CELLS[size].columns + GAP[size];

/** No line beside the star is wider: an eye finds the next one. */
const WORDS_AT_MOST = 60;
/** From the words to where all words of the chat end. */
const roomForChats = (size: StarSize, columns: number): number =>
  Math.max(1, marginOf(columns) + insideMargins(columns) - wordsBegin(size, columns));
const widthBeside = (size: StarSize, columns: number): number =>
  Math.min(WORDS_AT_MOST, Math.max(1, columns - wordsBegin(size, columns)));

/** Whether the last chats have room beside the star, under the words that stand there in any case. */
export function cardFitsBeside(size: StarSize | undefined, columns: number, news: readonly string[]): boolean {
  if (size === undefined || roomForChats(size, columns) < CHATS_FROM) return false;
  return rowsOf(wordsInAnyCase(widthBeside(size, columns), news, needsRows(size, columns, news))) + 1 + CARD_ROWS <= STAR_CELLS[size].rows;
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
  const isBeside = size !== undefined && roomForChats(size, columns) >= CHATS_FROM;
  const words = wordsInAnyCase(isBeside ? widthBeside(size, columns) : insideMargins(columns), news, size !== undefined && needsRows(size, columns, news));
  const rowsOfNotice = notice === undefined ? 0 : NOTICE_ROWS_BELOW;
  const used = size !== undefined && !isBeside ? STAR_CELLS[size].rows : rowsOf(words);
  const chats = Math.min(CHATS_AT_START, rowsOfStart(size, columns, rows) + ROWS_OF_THE_HINT - used - rowsOfNotice - ROWS_AROUND_CHATS);
  if (columns < CHATS_FROM + 10 || chats < FEWEST_CHATS) return { place: "row", chats: 0, isAiry: false };
  return { place: isBeside ? "beside" : "below", chats, isAiry: false };
}

/** Rows that the notice takes below the star. */
export const NOTICE_ROWS_BELOW = 3;

/** The line about safety of an ordinary start (start-safety-line.ts), for the rows that it will take. */
const USUAL_SAFETY = "It asks before it edits files and before most commands that change or send something.";

/** Beside the small star there is no room for every word: what is new needs its rows, and in a narrow window each line takes two. */
const needsRows = (size: StarSize, columns: number, news: readonly string[]): boolean =>
  size === "small" && (news.length > 0 || widthBeside(size, columns) < WORDS_IN_THE_PICTURE);

/** Whether the notice has room beside the star, under the other words. Else it stands below: neither the star nor a word that a person sees already gives way. */
export function noticeStandsBeside(size: StarSize, columns: number, news: readonly string[], notice: string): boolean {
  const width = widthBeside(size, columns);
  const isTight = needsRows(size, columns, news);
  const words = [...startWords({ name: "Omega", version: "", width, isTight }), ...laterWords({ safety: USUAL_SAFETY, news, notice, width, isTight })];
  return rowsOf(words) <= STAR_CELLS[size].rows;
}

/**
 * The words beside the star, from the first picture on in their final places: whose it is, what answers, where it works, and the three keys
 * that lead to all others. The last chats say their own keys, so beside them those are left out. `isTight`: {@link needsRows}.
 */
function startWords({ name, version, folder, branch, model, mcp, width, hasKeys = true, isTight = false }: {
  readonly name: string; readonly version: string; readonly folder?: string | undefined; readonly branch?: string | undefined;
  /** Undefined while it is not known. */ readonly model?: string | undefined; readonly mcp?: string | undefined; readonly width: number; readonly hasKeys?: boolean; readonly isTight?: boolean;
}): readonly StartWord[] {
  const place = folder === undefined || branch === undefined || branch === "" ? folder : `${folder} (${fromOutside(branch)})`;
  const title = `${name} v${version}`;
  // The model and the servers are known a moment later: behind the folder they move nothing, and what has no room is left out.
  const inOneRow = (...parts: readonly (string | undefined)[]): StartWord =>
    word(wholeParts(parts.filter((part) => part !== undefined && part !== "").join(" · "), width), "quiet");
  if (isTight) return [{ ...word(`${title} · ${MAKER}`, "name"), lead: name.length }, inOneRow(place, model, mcp)];
  return [
    { ...word(title, "name"), lead: name.length },
    word(MAKER, "maker"),
    NO_WORDS,
    word(model ?? "", "text"),
    inOneRow(place, mcp),
    ...(hasKeys ? [NO_WORDS, word(wholeParts(START_KEYS, width), "quiet")] : []),
  ];
}

/** What stands below them where there is something to say. */
function laterWords({ safety, safetyComes = false, news, notice, width, isTight = false }: {
  readonly safety?: string | undefined; /** Its rows are kept until then. */ readonly safetyComes?: boolean; readonly news: readonly string[]; readonly notice?: string | undefined; readonly width: number; readonly isTight?: boolean;
}): readonly StartWord[] {
  const gap = isTight ? [] : [NO_WORDS];
  const said = sentence(safety ?? "", "quiet", width);
  const usual = sentence(USUAL_SAFETY, "quiet", width).rows;
  const rows = Math.max(said.rows, !safetyComes ? 0 : isTight ? Math.min(2, usual) : usual);
  return [
    ...(safety === undefined && !safetyComes ? [] : [...gap, { ...said, rows }]),
    ...(news.length === 0 ? [] : [NO_WORDS, word("New", "name"), ...news.map((line) => sentence(line, "text", width, 2)), word(ALL_NEWS, "quiet")]),
    ...(notice === undefined ? [] : [...gap, ...notice.split("\n").map((line) => sentence(line, "quiet", width))]),
  ];
}

/** Before the last chats: the words that stand there in any case. */
const wordsInAnyCase = (width: number, news: readonly string[], isTight: boolean): readonly StartWord[] => [
  ...startWords({ name: "Omega", version: "", width, hasKeys: false, isTight }),
  ...laterWords({ news, width, isTight }),
];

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
  : kind === "maker" ? { color: rolesOf(theme).accent }
  : { color: theme.text, bold: kind === "name" };

/** A word in the colours of the star, from its indigo to its violet. */
function StarWord({ theme, text }: WithTheme & { readonly text: string }) {
  const { accent, violet } = rolesOf(theme);
  const letters = [...text];
  return (
    <Text wrap="truncate-end">
      {letters.map((letter, index) => (
        <Text key={index} color={mixed(accent, violet, index / Math.max(1, letters.length - 1))}>{letter}</Text>
      ))}
    </Text>
  );
}

/** A line that the light of the arriving star runs over: before it quiet but readable, then a bright crest, then as it stays. */
function WokenText({ theme, word, index, seconds, isLight, room }: WithTheme & {
  readonly word: StartWord; readonly index: number; readonly seconds: number; readonly isLight: boolean; /** A line that needs two rows wakes as a whole. */ readonly room: number;
}) {
  const quiet = readInEveryWindow(theme.muted);
  const own = ownLook(theme, word.kind);
  const reached = Math.floor((seconds - WAKES_AT - index * LINE_S) / LETTER_S);
  if (reached <= 0) return <Rows text={word.text === "" ? " " : word.text} room={room} look={{ color: quiet }} isName={word.kind === "name"} />;
  if (reached >= word.text.length + CREST || (word.text.length > room && reached >= room)) {
    if (word.kind === "maker") return <StarWord theme={theme} text={word.text} />;
    if (word.lead === undefined) return <Rows text={word.text} room={room} look={own} isName={word.kind === "name"} />;
    return (
      <Text wrap="truncate-end">
        <Text color={rolesOf(theme).brightOnPage} bold>{word.text.slice(0, word.lead)}</Text>
        <Text color={quiet}>{word.text.slice(word.lead)}</Text>
      </Text>
    );
  }
  if (word.text.length > room) return <Rows text={word.text === "" ? " " : word.text} room={room} look={{ color: quiet }} isName={word.kind === "name"} />;
  const letters = [...word.text];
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
  /** The chat this folder was left with (last-chat.ts). It is known a moment later: its row is kept, so that the message box stays. */
  readonly lastChat?: string | undefined;
  readonly mayHaveLastChat?: boolean;
  /** Of the window: the row begins where all words do. */
  readonly columns?: number | undefined;
}

/** Between the header and the message box, until the first message: the last chat of this folder. */
export function StartGap({ theme, lastChat, mayHaveLastChat = false, columns }: StartGapProps) {
  const row = lastChat ?? (mayHaveLastChat ? " " : undefined);
  return (
    <Box marginTop={1} marginLeft={marginOf(columns ?? 80)} flexDirection="column">
      {row === undefined ? null : <Text color={readInEveryWindow(theme.muted)} wrap="truncate-end">{row}</Text>}
    </Box>
  );
}

/** The rows of the last chats over the message box, until they are known, so that the box stays where it is. */
export const CardGap = () => <Box height={CARD_ROWS + 1} flexShrink={0} />;
