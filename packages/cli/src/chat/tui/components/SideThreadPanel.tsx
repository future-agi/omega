/**
 * The questions beside the chat (`/btw`). In a wide window they stand at its right at full height, behind one hairline, so the chat goes on
 * beside them; in a narrow one they take the place of the message box:
 *
 *     │
 *     │  btw                                     tools off
 *     │
 *     │   ❯ what is a monad?
 *     │
 *     │   ✦ A value in a context, with a rule for what comes next.
 *     │
 *     │  ─────────────────────────────────────────────────
 *     │   ❯ Ask a follow-up
 *     │  ─────────────────────────────────────────────────
 *     │     Enter asks · Esc closes · Ctrl+Y copies
 *
 * While it is open it has the keys alone: the message box rests and hears none of them.
 */
import { Box, type DOMElement, measureElement, Text } from "ink";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cellWidth, frameSigns } from "../../cell-width.js";
import { nameOnScreen } from "../../terminal-text-sanitizer.js";
import { useLiveState } from "../live-state.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel, subscribeMotion } from "../motion.js";
import { mouseColumn, parseMouseEvent } from "../mouse.js";
import { isLowWindow, surfaceEdge, surfaceWidth, windowAround } from "../page.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import { isAnswered, type SideTurn } from "../side-thread.js";
import { FUTURE_AGI_STAR_SPINNER, type TuiTheme } from "../theme.js";
import type { WithTheme } from "../types.js";
import { wrapWords } from "./approval-card-text.js";
import { HardwareCursor } from "./HardwareCursor.js";
import { Markdown } from "./Markdown.js";
import { OMEGA_STAR, PERSON_MARK, personTone } from "./surface/marks.js";
import { InWords } from "./surface/place.js";
import { type Tone, toneColour, WordRun } from "./surface/Words.js";
import { hairlineColour, justDone, roomToWrite, wholeParts } from "./surface/WriteBox.js";

const CURSOR_GLYPH = "\u258D";
/** The signs stand two columns before the words, as in the chat. */
const SIGN = 2;
/** Beside the chat: the hairline, a gap, the edge of the lines, the sign, the words; at the right one free column, two behind words. */
const DOCKED = { lineAt: 2, wordsAt: 5, lineEnds: 1, wordsEnd: 2 } as const;
/** So many rows of an unsent question are seen at once: its end, where one writes. */
const MOST_DRAFT_ROWS = 4;
/** Name, empty row; empty row, hairline, hairline. In the place of the message box one more hairline stands above the name. */
const ROWS_AROUND = 5;
const STAR_MS = 160;
const SAID_MS = 2_000;
const EMPTY =
  "Ask something on the side. The answer sees this chat, uses no tools, and is not added to it.";

export interface SidePanelPlace {
  /** From the left edge of the panel to its lines, and how long they are. */
  readonly lineAt: number;
  readonly lineCells: number;
  readonly wordsAt: number;
  readonly room: number;
}

/** Where everything stands in a panel of so many columns. In the place of the message box its words are where those of the chat are. */
export function sidePanelPlace(width: number, isDocked: boolean): SidePanelPlace {
  if (isDocked) {
    const { lineAt, wordsAt, lineEnds, wordsEnd } = DOCKED;
    return {
      lineAt,
      lineCells: width - lineAt - lineEnds,
      wordsAt,
      room: width - wordsAt - wordsEnd,
    };
  }
  const room = roomToWrite(width);
  const [lineAt, lineCells] = [surfaceEdge(width), surfaceWidth(width)];
  return { lineAt, lineCells, room, wordsAt: lineAt + Math.ceil((lineCells - room) / 2) };
}

export interface SideThreadPanelProps extends WithTheme {
  readonly turns: readonly SideTurn[];
  /** Beside the chat, at the full height of the window. */
  readonly isDocked: boolean;
  /** Of the panel. */
  readonly columns: number;
  /** Docked its height, else the most that it may take. */
  readonly rows: number;
  /** The rows that the chat has below its message box: the two boxes stand at one height. */
  readonly rowsBelow?: number;
  /** False while something in the chat has the keys, such as a permission. */
  readonly isActive?: boolean;
  readonly motion?: MotionLevel;
  readonly hardwareCursor?: boolean;
  /** What was typed here before and not sent. */
  readonly draft?: string;
  readonly onDraft?: (words: string) => void;
  readonly onAsk: (question: string) => void;
  readonly onClose: () => void;
  /** Copies an answer and gives the words that say so. */
  readonly onCopy?: (answer: string) => string;
  /** Beside the chat, whose last column is `from`: gets what takes a report of the mouse that is for the panel. `step`: rows for each turn of the wheel. */
  readonly mouse?:
    | {
        readonly ref: RefObject<((report: string) => boolean) | null>;
        readonly from: number;
        readonly step: () => number;
      }
    | undefined;
}

const heightOf = ({ current }: RefObject<DOMElement | null>): number =>
  current === null ? 0 : measureElement(current).height;

/** The sign before the first row of what somebody says. */
function Signed({
  theme,
  sign,
  tone,
  children,
}: WithTheme & {
  readonly sign: string;
  readonly tone: Tone;
  readonly children: React.ReactNode;
}) {
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box position="absolute" marginLeft={-SIGN} width={1}>
        <Text color={toneColour(theme, tone, undefined)}>{sign}</Text>
      </Box>
      {children}
    </Box>
  );
}

/** While the answer is awaited the star turns; with motion off it stands still. */
function Awaited({ theme, motion }: { readonly theme: TuiTheme; readonly motion: MotionLevel }) {
  const [frame, setFrame] = useState(0);
  useEffect(
    () =>
      subscribeMotion({
        level: motion,
        baseMs: STAR_MS,
        onTick: () => setFrame((now) => (now + 1) % FUTURE_AGI_STAR_SPINNER.length),
      }),
    [motion],
  );
  const sign = motion === "off" ? OMEGA_STAR : FUTURE_AGI_STAR_SPINNER[frame]!;
  return (
    <Signed theme={theme} sign={sign} tone="accent">
      <Text color={toneColour(theme, "dim", undefined)}>Answering</Text>
    </Signed>
  );
}

function Turn({
  theme,
  turn: { question, answer, failed },
  room,
  motion,
}: WithTheme & { readonly turn: SideTurn; readonly room: number; readonly motion: MotionLevel }) {
  return (
    <>
      <Signed theme={theme} sign={PERSON_MARK} tone={personTone(theme)}>
        {question
          .split("\n")
          .flatMap((line) => wrapWords(nameOnScreen(line), room))
          .map((row, index) => (
            <Text key={index} wrap="truncate-end" color={toneColour(theme, "bright", undefined)}>
              {row === "" ? " " : row}
            </Text>
          ))}
      </Signed>
      <Box marginTop={1} flexDirection="column" flexShrink={0}>
        {failed !== undefined ? (
          <Signed theme={theme} sign={OMEGA_STAR} tone="bad">
            {wrapWords(`No answer: ${nameOnScreen(failed)}`, room).map((row, index) => (
              <Text key={index} wrap="truncate-end" color={toneColour(theme, "bad", undefined)}>
                {row}
              </Text>
            ))}
          </Signed>
        ) : answer !== undefined ? (
          <Signed theme={theme} sign={OMEGA_STAR} tone="accent">
            <Markdown theme={theme} text={answer} columns={room} />
          </Signed>
        ) : (
          <Awaited theme={theme} motion={motion} />
        )}
      </Box>
    </>
  );
}

export function SideThreadPanel({
  theme,
  turns,
  isDocked,
  columns,
  rows,
  rowsBelow = 1,
  isActive = true,
  motion = DEFAULT_MOTION_LEVEL,
  hardwareCursor = false,
  draft: kept = "",
  onDraft,
  onAsk,
  onClose,
  onCopy,
  mouse,
}: SideThreadPanelProps) {
  const { lineAt, lineCells, wordsAt, room } = sidePanelPlace(columns, isDocked);
  const [draft, setDraft, liveDraft] = useLiveState(kept);
  const write = (words: string): void => {
    setDraft(words);
    onDraft?.(words);
  };
  const [said, setSaid] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (said === undefined) return undefined;
    const timer = setTimeout(() => setSaid(undefined), SAID_MS);
    return () => clearTimeout(timer);
  }, [said]);

  const draftRows =
    draft === "" ? [""] : draft.split("\n").flatMap((line) => wrapWords(line, room - 1));
  const shownDraft = draftRows.slice(-MOST_DRAFT_ROWS);
  const below = Math.max(1, rowsBelow);
  // Beside the chat its first question stands at the height of the first one there: a high window has an empty row above both.
  const hasAir = isDocked && !isLowWindow(rows);
  const around = ROWS_AROUND + (hasAir || !isDocked ? 1 : 0);
  const view = Math.max(1, rows - around - shownDraft.length - below);

  // How far up one has read: 0 stands at the end, and stays there when more comes.
  const [up, setUp, liveUp] = useLiveState(0);
  const all = useRef<DOMElement | null>(null);
  const last = useRef<DOMElement | null>(null);
  const [height, setHeight] = useState(0);
  const most = Math.max(0, height - view);
  const read = (by: number): void => setUp(Math.max(0, Math.min(most, liveUp() + by)));
  const answered = turns.filter(isAnswered).length;
  const wasAnswered = useRef(answered);
  useLayoutEffect(() => {
    const now = heightOf(all);
    if (now !== height) setHeight(now);
    if (answered !== wasAnswered.current) {
      wasAnswered.current = answered;
      // An answer that is longer than the panel is read from its question on.
      if (liveUp() === 0) setUp(Math.max(0, heightOf(last) - view));
    } else if (liveUp() > Math.max(0, now - view)) setUp(Math.max(0, now - view));
  });
  useEffect(() => {
    if (mouse === undefined) return undefined;
    const { ref, from, step } = mouse;
    ref.current = (report) => {
      if ((mouseColumn(report) ?? 0) <= from) return false;
      const event = parseMouseEvent(report);
      if (event?.kind === "wheel-up") read(step());
      if (event?.kind === "wheel-down") read(-step());
      // A press here means nothing in the chat. A button that went down there is still the chat's when it moves or comes up here.
      return event !== undefined;
    };
    return () => {
      ref.current = null;
    };
  });

  const newest = turns.flatMap(({ answer }) => (answer === undefined ? [] : [answer])).at(-1);
  usePickerInput(
    (input, key, pasted) => {
      const words = liveDraft();
      const letter = key.ctrl ? input.toLowerCase() : undefined;
      if (key.escape) {
        onClose();
        return "closed";
      }
      if (letter === "c") {
        if (words === "") onClose();
        else write("");
        return "drop";
      }
      if (key.return) {
        const question = words.trim();
        if (question === "") return "drop";
        write("");
        setUp(0);
        onAsk(question);
        return undefined;
      }
      if (key.upArrow || key.downArrow) read(key.upArrow ? 1 : -1);
      else if (key.pageUp || key.pageDown) read(key.pageUp ? view - 1 : 1 - view);
      else if (key.backspace || key.delete) write([...words].slice(0, -1).join(""));
      else if (letter === "u") write("");
      else if (letter === "w") write(words.replace(/\S+\s*$/u, ""));
      else if (letter === "y") {
        if (newest !== undefined && onCopy !== undefined) setSaid(onCopy(newest));
      } else if (!key.ctrl && !key.meta && !key.tab) {
        const text = pasted
          ? input.replace(/\r\n?/gu, "\n").replace(/[^\P{Cc}\n]/gu, "")
          : filterChunkText(input);
        if (text !== undefined && text !== "") write(words + text);
      }
      return undefined;
    },
    { isActive, breaksAreText: () => true },
  );

  const typed = useRef<DOMElement | null>(null);
  const drawsCursor = isActive && !hardwareCursor;
  const asks = turns.length === 0 ? "Ask on the side" : "Ask a follow-up";
  const tone: Tone = isActive ? "accent" : "rest";
  const hints = [
    "Enter asks",
    "Esc closes",
    ...(most > 0 ? ["Up and Down read"] : []),
    ...(newest === undefined || onCopy === undefined ? [] : ["Ctrl+Y copies"]),
  ].join(" · ");
  const line = (
    <Box marginLeft={lineAt} flexShrink={0}>
      <Text wrap="truncate-end" color={hairlineColour(theme, "rest")}>
        {frameSigns("─".repeat(Math.max(1, lineCells)))}
      </Text>
    </Box>
  );
  const page = (
    <Box
      flexDirection="column"
      flexShrink={0}
      width={columns}
      {...(isDocked ? { height: rows } : {})}
    >
      {isDocked ? null : line}
      <Box
        marginTop={hasAir ? 1 : 0}
        marginLeft={lineAt}
        width={lineCells}
        flexShrink={0}
        justifyContent="space-between"
      >
        <Text bold color={toneColour(theme, isActive ? "bright" : "muted", undefined)}>
          btw
        </Text>
        <Text color={toneColour(theme, "dim", undefined)}>tools off</Text>
      </Box>
      <Box
        marginTop={1}
        flexDirection="column"
        flexShrink={0}
        overflow="hidden"
        justifyContent={most > 0 ? "flex-end" : "flex-start"}
        height={isDocked || most > 0 ? view : Math.max(1, height)}
      >
        <Box
          ref={all}
          marginLeft={wordsAt}
          marginBottom={-Math.min(up, most)}
          width={room}
          flexDirection="column"
          flexShrink={0}
        >
          <InWords columns={windowAround(room)}>
            {turns.length === 0 ? (
              <Text color={toneColour(theme, "muted", undefined)}>{EMPTY}</Text>
            ) : (
              turns.map((turn, index) => (
                <Box
                  key={turn.id}
                  {...(index === turns.length - 1 ? { ref: last } : {})}
                  marginTop={index === 0 ? 0 : 1}
                  flexDirection="column"
                  flexShrink={0}
                >
                  <Turn theme={theme} turn={turn} room={room} motion={motion} />
                </Box>
              ))
            )}
          </InWords>
        </Box>
      </Box>
      <Box height={1} flexShrink={0} />
      {line}
      <Box ref={typed} marginLeft={wordsAt} width={room} flexDirection="column" flexShrink={0}>
        <Box position="absolute" marginLeft={-SIGN} width={1}>
          <Text bold={isActive} color={toneColour(theme, tone, undefined)}>
            {PERSON_MARK}
          </Text>
        </Box>
        {draft === "" ? (
          <Text wrap="truncate-end" color={toneColour(theme, "dim", undefined)}>
            {/* As in the message box: the cursor stands over the first of the grey words. */}
            {drawsCursor ? (
              <Text color={toneColour(theme, "accent", undefined)} inverse>
                {asks.slice(0, 1)}
              </Text>
            ) : (
              asks.slice(0, 1)
            )}
            {asks.slice(1)}
          </Text>
        ) : (
          shownDraft.map((row, index) => (
            <Text key={index} wrap="truncate-end" color={toneColour(theme, "text", undefined)}>
              {row === "" ? " " : row}
              {drawsCursor && index === shownDraft.length - 1 ? (
                <Text color={toneColour(theme, "accent", undefined)}>{CURSOR_GLYPH}</Text>
              ) : null}
            </Text>
          ))
        )}
      </Box>
      {isActive && hardwareCursor ? (
        <HardwareCursor
          anchor={typed}
          column={cellWidth(shownDraft.at(-1) ?? "")}
          row={shownDraft.length - 1}
        />
      ) : null}
      {line}
      <Box marginLeft={wordsAt} width={room} height={below} flexShrink={0}>
        <Text wrap="truncate-end">
          <WordRun
            theme={theme}
            words={
              said !== undefined
                ? justDone(said)
                : isActive
                  ? [{ text: wholeParts(hints, room), tone: "dim" }]
                  : ""
            }
            on={undefined}
          />
        </Text>
      </Box>
    </Box>
  );
  if (!isDocked) return page;
  return (
    <Box flexShrink={0} width={columns} height={rows}>
      <Box position="absolute" flexDirection="column" width={1}>
        {Array.from({ length: rows }, (_, index) => (
          <Text key={index} color={hairlineColour(theme, "rest")}>
            {frameSigns("│")}
          </Text>
        ))}
      </Box>
      {page}
    </Box>
  );
}
