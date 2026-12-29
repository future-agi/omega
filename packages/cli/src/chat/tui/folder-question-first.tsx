import { Box, Text, useInput } from "ink";
import { useEffect, useRef, useState } from "react";
import stringWidth from "string-width";
import { ciEnvironment } from "../../cli-headless-exit.js";
import { regExpTest } from "../../own-fields.js";
import { resolveDirectoryKey, shouldRunDirectoryTrustCeremony } from "../directory-trust.js";
import { withHiddenKeys } from "../hidden-keys.js";
import { startAnswerIsKept, startWithoutQuestion } from "../trust-answer-kept.js";
import { longLoadWords, type LongLoad } from "./bottom-rows.js";
import { wrapWords } from "./components/approval-card-text.js";
import { CHOICE_HINT } from "./components/choice-hint.js";
import { airOfQuestion, Answers } from "./components/surface/QuestionCard.js";
import type { useComposerDraft } from "./composer-draft.js";
import { hasEarlyEnter } from "./folder-question-start.js";
import { KeyParts } from "./consent-gesture.js";
import {
  FolderCard,
  folderWordsWidth,
  QuestionChoice,
  questionAir,
} from "./folder-question-frame.js";
import {
  enterBehind,
  hasWordsEnter,
  markedIn,
  pressed,
  readOf,
  saidWith,
  signsOf,
  WORDS_AFTER_MS,
  type EnterRun,
  type FolderNow,
  type FolderPart,
} from "./folder-question-keys.js";
import {
  COMPACT_UP_TO_COLUMNS,
  ENTER_SAYS,
  folderTitle,
  nextEnterAfterMs,
  saidInOneRow,
  SHORT_UP_TO_ROWS,
  START_READABLE_MS,
  TRUST_ANSWERS,
  TRUST_CHOOSE,
  TRUST_ENTER_SENDS,
  TRUST_KEY_HELD,
  TRUST_MEANS,
  TRUST_NOW_PRESS,
  TRUST_SAYS,
  TRUST_TOO_EARLY,
  waitWords,
  type FolderBegun,
  type TrustPromptChoice,
} from "./folder-question-words.js";
import { asAnswerKey } from "./terminal-input-guard.js";
import { rolesOf, type TuiTheme } from "./theme.js";

/**
 * The question about the folder on the first screen, while the chat still loads. It says only what is known without reading the folder: its
 * name, its path and the two answers. What a yes means comes a moment later, when the folder has been read behind it. Keys go through the
 * same rules as on the whole question (folder-question-keys.ts), which takes its place in the same rows. A no counts here. A yes is given
 * only there: an Enter that took it here, once its words had stood, is handed on, and any other key behind it takes it back.
 */

/** Below this size, where the chat is printed into the terminal, the whole question comes by itself. On a screen of its own it never does. */
const FEWEST_COLUMNS = 61;
const FEWEST_ROWS = 22;
/** From here on what was drawn is on the terminal: Ink holds a picture back for a thirtieth of a second. */
const ON_SCREEN_MS = 40;
/** This often it is noted that no key waits. */
const LOOK_MS = 20;
/** A name that is drawn as it is: no sign that cannot be seen, and nothing that may be a key. */
const PLAIN_PATH = /^[\w ./\\:~@+,()-]+$/u;
const MAY_BE_KEY = /[\w-]{24,}/u;

/** The folder the first screen asks about, by the same rules as the chat behind it. Undefined: the box comes, and the chat asks if it must. */
export function folderToAskAbout(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
  terminal: {
    readonly isTTY: boolean;
    readonly columns: number;
    readonly rows: number;
    /** The chat has a screen of its own: there no message box stands before the question, in no window and for no name. */
    readonly isOwnScreen?: boolean;
  },
): string | undefined {
  if (!terminal.isTTY || ciEnvironment(env)) return undefined;
  const directory = resolveDirectoryKey(workspaceRoot);
  const hasForm =
    terminal.columns >= FEWEST_COLUMNS &&
    terminal.rows >= FEWEST_ROWS &&
    isDrawnAsItIs(directory, folderWordsWidth(terminal.columns, false));
  if (terminal.isOwnScreen !== true && (!hasForm || !isAnswerKept(workspaceRoot, env)))
    return undefined;
  if (startWithoutQuestion(workspaceRoot, env) !== undefined) return undefined;
  return shouldRunDirectoryTrustCeremony({ workspaceRoot, env }) ? directory : undefined;
}

/** Whether an answer to it is kept for the next time. */
export const isAnswerKept = (workspaceRoot: string, env: NodeJS.ProcessEnv): boolean =>
  startAnswerIsKept(workspaceRoot, env).kept;

/** The path in one row, with no sign that cannot be seen. */
const isDrawnAsItIs = (directory: string, width: number): boolean =>
  regExpTest(PLAIN_PATH, directory) &&
  !regExpTest(MAY_BE_KEY, directory) &&
  directory.length <= width;

/** How the whole question is laid out in this window (TrustPrompt.tsx), so that this one stands in the same rows. */
function layoutOf(theme: TuiTheme, columns: number, rows: number, isKept: boolean) {
  const isShort = rows <= SHORT_UP_TO_ROWS;
  const isCompact = columns <= COMPACT_UP_TO_COLUMNS;
  const isOneText = isShort || isCompact;
  const width = folderWordsWidth(columns, isShort);
  /** What a yes means, in rows. */
  const inRows = (means: readonly [string, string]): readonly string[] =>
    (isOneText ? [means.join(" ")] : means).flatMap((text) => wrapWords(text, width));
  const meansRows = Math.max(...Object.values(TRUST_MEANS).map((means) => inRows(means).length));
  // The title, the path, the answers and the keys, and in a window with air what stands between them.
  const around = isShort
    ? 5
    : 10 + airOfQuestion(rolesOf(theme).hasSurfaces, rows) + questionAir(theme, rows);
  const hasRoom = meansRows + around + (isKept ? 0 : 1) < rows;
  return { isShort, isCompact, isOneText, width, inRows, meansRows, hasRoom };
}

export function FolderQuestionFirst({
  theme,
  columns,
  rows,
  directory,
  isKept = true,
  draft,
  begun,
  loads,
  onSend,
  onChoice,
  onLeave,
}: {
  readonly theme: TuiTheme;
  readonly columns: number;
  readonly rows: number;
  readonly directory: string;
  /** Else the answer counts for this chat only, the question says so, and no yes is marked by itself. */
  readonly isKept?: boolean;
  readonly draft: Pick<ReturnType<typeof useComposerDraft>, "read" | "edit" | "hasNonWhitespace">;
  /** What the keys have come to. The chat goes on with it. */
  readonly begun: { current: FolderBegun };
  readonly loads: LongLoad;
  /** The words were sent: they go out, and nothing is decided. */
  readonly onSend: () => void;
  readonly onChoice: (choice: TrustPromptChoice) => void;
  readonly onLeave: () => void;
}) {
  const [, draw] = useState(0);
  const drawAgain = (): void => draw((times) => times + 1);
  const parts = useRef<KeyParts>(undefined);
  parts.current ??= new KeyParts();
  const enterRun = useRef<EnterRun>(undefined);
  const entersInRead = useRef(0);
  /** A no counts from here on. */
  const noInMs = (): number => START_READABLE_MS - (Date.now() - begun.current.since);
  /** Since when the words about a yes stand on the terminal. */
  const stoodSince = useRef<number>(undefined);
  /** When waiting keys were last read, and the time before that. The code of the chat holds them back: what comes now was not pressed before the earlier one. */
  const looks = useRef<readonly [number, number]>([performance.now(), performance.now()]);
  const yesInMs = (): number =>
    START_READABLE_MS - (looks.current[0] - (stoodSince.current ?? Number.POSITIVE_INFINITY));
  useEffect(() => {
    const look = setInterval(() => {
      looks.current = [looks.current[1], performance.now()];
      const { hasStood, stood, since } = begun.current;
      if (
        hasStood !== true &&
        Date.now() - since - (performance.now() - looks.current[0]) >= START_READABLE_MS
      )
        begun.current = { ...begun.current, hasStood: true };
      if (stood === undefined || stood.isRead || yesInMs() > 0) return;
      begun.current = { ...begun.current, stood: { ...stood, isRead: true } };
      drawAgain();
    }, LOOK_MS);
    // What was typed at the shell meanwhile is read now, and means nothing here.
    const wentOn = (): void => {
      if (stoodSince.current !== undefined) stoodSince.current = performance.now();
      const { stood } = begun.current;
      begun.current = {
        ...begun.current,
        isYes: false,
        ...(stood === undefined ? {} : { stood: { ...stood, since: Date.now(), isRead: false } }),
      };
      drawAgain();
    };
    process.on("SIGCONT", wentOn);
    return () => {
      clearInterval(look);
      process.off("SIGCONT", wentOn);
    };
  }, [begun]);
  const facts = (part: FolderPart): FolderNow => {
    const now = Date.now();
    const hasStood = noInMs() <= 0;
    const isReadable = begun.current.stood?.isRead === true;
    if (part.kind === "enter") {
      const since = now - (begun.current.enterAt ?? Number.NEGATIVE_INFINITY);
      enterRun.current = enterBehind(
        enterRun.current,
        entersInRead.current > 0 ? 0 : since,
        known === undefined ? hasStood : isReadable,
      );
      entersInRead.current += 1;
    }
    begun.current = {
      ...begun.current,
      enterAt: part.kind === "enter" ? now : undefined,
      enterRun: enterRun.current,
    };
    const isSecondPress =
      part.kind === "enter" && (enterRun.current === "held" || enterRun.current === "maybe");
    const isForWhole = part.kind === "press" && regExpTest(/^[ p]$/iu, part.key);
    return {
      ...FIRST,
      own,
      now,
      words: draft.read(),
      hasStood,
      hasStoodForWords: now - begun.current.since >= WORDS_AFTER_MS,
      isReadable: isReadable && !isForWhole, // Space and "p" are for the whole question
      isSettled: isReadable,
      isSecondPress,
    };
  };
  useInput((input, inkKey) => {
    const key = asAnswerKey(inkKey, input);
    if (key.ctrl === true && (input === "c" || input === "d")) return; // the first screen itself leaves with these
    entersInRead.current = 0;
    for (const part of readOf(parts.current!, input, key, draft.hasNonWhitespace())) {
      begun.current = { ...begun.current, isYes: false }; // an Enter as well: then the first one was held down
      const step = pressed(begun.current.keys, part, facts(part));
      let says: string | undefined = begun.current.says;
      for (const act of step.acts) {
        if (act.do === "say")
          says = act.what === undefined ? undefined : TRUST_SAYS[act.what](act.key ?? "");
        else if (act.do === "write") draft.edit(draft.read() + act.text);
        else if (act.do === "erase")
          draft.edit(signsOf(draft.read()).slice(0, -act.signs).join(""));
      }
      begun.current = { ...begun.current, keys: step.keys, says };
      drawAgain();
      for (const act of step.acts) {
        if (act.do === "send") return onSend();
        if (act.do === "later") return onChoice({ kind: "later" });
        if (act.do === "leave") return onLeave();
        if (act.do !== "answer") continue;
        if (act.at !== own)
          return onChoice({ kind: "decide", decision: "reduced", remember: isKept });
        begun.current = { ...begun.current, isYes: true, says: undefined };
        drawAgain();
      }
    }
  });
  const { isShort, isCompact, isOneText, width, inRows, meansRows, hasRoom } = layoutOf(
    theme,
    columns,
    rows,
    isKept,
  );
  const fits = (row: string): boolean => row.length <= width;
  /** The same as `cardLine` does with a row of the whole question. */
  const inOneRow = (row: string): string =>
    fits(row) ? row : `${wrapWords(row, Math.max(1, width - 2))[0]}…`;
  /** Its path can be shown. Where it cannot, or where the window has no room, only the whole question says what a yes means. */
  const isPlain = isDrawnAsItIs(directory, width);
  /** What a yes means and what the folder brings, where every part of it has its row here as on the whole question. */
  const [first = "", second = "", brings = ""] = begun.current.read?.words ?? [];
  const means = inRows([first, second]);
  const isWhole =
    begun.current.read?.words !== undefined && means.length <= meansRows && fits(brings);
  const known =
    isWhole && isPlain && hasRoom && isKept
      ? `${first}${isOneText ? " " : "\n"}${second}\n${brings}`
      : undefined;
  const size = `${columns}x${rows}`;
  useEffect(() => {
    begun.current = { ...begun.current, stood: undefined, isYes: false };
    stoodSince.current = undefined;
    if (known === undefined) return;
    const timer = setTimeout(() => {
      const stood = { words: known, size, since: Date.now(), isRead: false };
      begun.current = { ...begun.current, stood };
      stoodSince.current = performance.now();
    }, ON_SCREEN_MS);
    return () => clearTimeout(timer);
  }, [begun, known, size]);
  /** Such a folder brings nothing but files to read, and the answer is kept: there the question marks Yes by itself. */
  const own = known === undefined ? undefined : FIRST.yes;
  const { keys, isYes, stood } = begun.current;
  const words = draft.read();
  const seen = { ...FIRST, own, words };
  const sends = hasWordsEnter(keys, seen);
  const marked = sends ? undefined : markedIn(keys, seen);
  const said = saidWith(keys, seen);
  const hasWords = words.trim() !== "";
  const last = begun.current.says;
  /** The last Enter did nothing: said in the row of the keys, so nothing moves. */
  const wasForNothing = last === TRUST_TOO_EARLY || last === TRUST_KEY_HELD;
  const nextEnterInMs = (): number =>
    wasForNothing
      ? nextEnterAfterMs(enterRun.current) -
        (Date.now() - (begun.current.enterAt ?? Number.NEGATIVE_INFINITY))
      : 0;
  const isTooSoon = nextEnterInMs() > 0;
  /** It came too soon and was the only key: the chat gives the yes for it, so nobody is told to press again. */
  const isNoted = known !== undefined && !sends && hasEarlyEnter(begun.current);
  const isHeld = last === TRUST_KEY_HELD && isTooSoon;
  const says = last === TRUST_CHOOSE || wasForNothing ? undefined : last;
  const isUnmarked = !sends && marked === undefined && keys.isOwnGone;
  const notice = hasWords
    ? typedRow(words, width)
    : saidInOneRow(says, isUnmarked, (row) => !isOneText && fits(row));
  const enterSends = isCompact ? "Enter sends it" : TRUST_ENTER_SENDS;
  const enterHint = sends
    ? `${said === undefined ? enterSends : ENTER_SAYS[said]} · Esc back`
    : isUnmarked
      ? "Esc back"
      : wasForNothing && fits(TRUST_NOW_PRESS)
        ? TRUST_NOW_PRESS
        : CHOICE_HINT;
  const bothHints = `${says} · ${enterHint}`; // as on the whole question
  const readyHint = hasWords && says !== undefined && fits(bothHints) ? bothHints : enterHint;
  /** No Enter answers yet: what a yes means is not known here, and its words and a no need their moment. A yes that was taken is given soon. */
  const isWaitingForNo = marked !== undefined && marked !== own && noInMs() > 0;
  const isWaitingForYes = marked === own && (stood?.isRead !== true || isYes === true);
  const isEarly = sends
    ? (said === "yes" || said === "mark") && stood?.isRead !== true
    : marked === undefined || isWaitingForNo || isWaitingForYes || isTooSoon || isNoted;
  const wasPressed = isHeld || (isEarly ? wasForNothing && !sends : readyHint === TRUST_NOW_PRESS);
  const isStarting = known === undefined && marked === undefined;
  const why = isYes === true || isNoted ? "taken" : isStarting ? "starting" : "soon";
  const wait = isHeld ? TRUST_KEY_HELD : waitWords(why, wasPressed, loads.loadsFor);
  /** What takes so long at the first start of a new version, where it has room. */
  const checks = `${wasPressed ? "Not yet. " : ""}${longLoadWords(loads)} · Esc back`;
  const isSaid = !isHeld && why === "starting" && loads.checksNewFiles && fits(checks);
  const waitHint = isSaid
    ? checks
    : fits(`${wait} · Esc back`)
      ? `${wait} · Esc back`
      : inOneRow(wait);
  const hint = isEarly || isHeld ? waitHint : readyHint;
  useEffect(() => {
    if (sends || !(isWaitingForNo || isTooSoon)) return; // for a yes it is drawn again above
    const timer = setTimeout(drawAgain, Math.max(20, noInMs(), nextEnterInMs()));
    return () => clearTimeout(timer);
  });
  const roles = rolesOf(theme);
  const names = directory.split(/[\\/]/u).filter((name) => name !== "");
  const title = folderTitle(isPlain ? (names.at(-1) ?? directory) : undefined, fits);
  const path = isPlain ? directory : " ";
  /** As soon as it is known, what a yes means here stands in these rows. */
  const meansHere = Array.from({ length: meansRows }, (_, row) =>
    known === undefined ? "" : (means[row] ?? ""),
  ).join("\n");
  const choices = TRUST_ANSWERS.map(({ words: answer }, i) => (
    <QuestionChoice
      key={answer}
      theme={theme}
      words={answer}
      isMarked={marked === i}
      isQuiet={isEarly}
    />
  ));
  const noticeRow =
    notice === undefined ? null : (
      <Text color={hasWords ? roles.bright : roles.waits} wrap="truncate-end">
        {notice}
      </Text>
    );
  const keptRow =
    isKept || !hasRoom ? null : (
      <Text color={roles.muted} wrap="truncate-end">
        {width < 40 ? "For this chat only." : "This answer counts for this chat only."}
      </Text>
    );
  const keysRow = (
    <Text color={wasPressed ? roles.waits : roles.dim} wrap="truncate-end">
      {hint}
    </Text>
  );
  if (isShort || !hasRoom)
    return (
      <FolderCard theme={theme} columns={columns} isShort>
        <Text color={roles.waits} bold>
          {title}
        </Text>
        {hasRoom ? (
          <>
            <Text color={roles.text}>{path}</Text>
            <Text color={roles.text}>{meansHere}</Text>
            {known === undefined || brings === "" ? null : (
              <Text color={roles.muted}>{brings}</Text>
            )}
          </>
        ) : null}
        {choices}
        {keptRow}
        {noticeRow}
        {keysRow}
      </FolderCard>
    );
  return (
    <Box flexDirection="column" marginTop={1}>
      <FolderCard theme={theme} columns={columns} rows={rows} title={title}>
        <Box flexDirection="column" marginTop={questionAir(theme, rows)}>
          <Text color={roles.muted}>{path}</Text>
          <Text color={roles.text}>{meansHere}</Text>
          <Text color={roles.muted}>{(known !== undefined && brings) || " "}</Text>
        </Box>
        <Box flexDirection="column" marginTop={1}>
          <Answers theme={theme}>
            {choices}
            <Text> </Text>
          </Answers>
        </Box>
        {noticeRow}
        {keptRow}
        <Box marginTop={1}>{keysRow}</Box>
      </FolderCard>
    </Box>
  );
}

/** What is true on the first screen before the folder is read: nothing is marked and no key says yes. */
const FIRST: Omit<FolderNow, "now" | "words" | "hasStood" | "hasStoodForWords" | "isSecondPress"> =
  {
    answers: [true, false], // in the order of TRUST_ANSWERS
    yes: 0,
    own: undefined,
    canShow: false,
    hasSpace: true,
    isWaiting: false,
    isReadable: false,
    isSettled: false,
    isFromShell: false,
    canLeave: true,
  };

/** The words on one row that keeps its end, with the cursor. */
function typedRow(words: string, columns: number): string {
  const signs = signsOf(withHiddenKeys(words).replace(/\s+/gu, " "));
  let from = signs.length;
  for (let used = 0; from > 0; from -= 1) {
    used += stringWidth(signs[from - 1]!);
    if (used > columns - 4) break;
  }
  return `› ${from > 0 ? "…" : ""}${signs.slice(from).join("")}▍`;
}
