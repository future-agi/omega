/**
 * Everything that Omega prints into the chat and that is no answer, in one of four forms: what broke off is a block with a red head, the
 * answer of a command that fills more than two rows is a card, what a program printed stands on a surface, and all else is one quiet
 * sentence with a word in front. JSON stays as it is, so that it can be copied whole, and so does everything under `/verbose`.
 */
import { Box, Text } from "ink";
import { isJsonReceipt, isJsonReceiptLine } from "../json-receipt.js";
import {
  atTheEdge,
  brokenCommand,
  MOST_NOTICE_LINES,
  noticeWord,
  printedOf,
  titleOf,
  troubleOf,
  type SaidTrouble,
  type Trouble,
} from "../notice-words.js";
import { saidFailure, screenNotice } from "../plain-screen.js";
import type { TuiMessage, WithTheme } from "../types.js";
import { ReceiptBlock } from "./ReceiptBlock.js";
import { AnswerCard } from "./surface/AnswerCard.js";
import { NoticeRow } from "./surface/NoticeRow.js";
import { TroubleBlock } from "./surface/TroubleBlock.js";

export interface SystemNoticeProps extends WithTheme {
  readonly message: TuiMessage;
  /** Between the margins. */
  readonly columns?: number | undefined;
  readonly isVerbose?: boolean;
  readonly fullscreen?: boolean;
  /** The name of Omega stands directly above it. */
  readonly underName?: boolean;
  readonly isLow?: boolean;
  /** For a chat that is read aloud: sentences, no block. */
  readonly saysWho?: boolean;
}

/** Heard, not seen: three sentences in the order in which they are read. */
const aloud = ({ word, what, safe, ways, keys, more }: Trouble): string =>
  [
    `${word}.`,
    /[.!?]$/u.test(what) ? what : `${what}.`,
    ...safe,
    ...ways,
    ...keys.map((key) => `${key}.`),
    ...more,
  ].join(" ");

/** It stands on a surface: a card about something that broke off, or a command's answer of more than two rows. */
export function noticeHasSurface(message: TuiMessage, isVerbose: boolean): boolean {
  if (isVerbose) return false;
  const said = (message as { readonly trouble?: SaidTrouble }).trouble;
  if (said !== undefined) return true;
  const text = screenNotice(message, isVerbose);
  if (saidFailure(message, text) !== undefined || brokenCommand(message, text) !== undefined)
    return true;
  const lines = text.split("\n");
  if (isJsonReceipt(text) || lines.some((line) => isJsonReceiptLine(line))) return false;
  return (
    /^sh-/u.test(message.id) ||
    (/^(?:cmd|sys-noboot)-/u.test(message.id) &&
      lines.filter((line) => line.trim() !== "").length > 2)
  );
}

export function SystemNotice({
  theme,
  message,
  columns,
  isVerbose = false,
  fullscreen = false,
  underName = false,
  isLow = false,
  saysWho = false,
}: SystemNoticeProps) {
  const text = screenNotice(message, isVerbose);
  const asItIs = (
    <ReceiptBlock
      theme={theme}
      text={text}
      {...(columns !== undefined ? { columns } : {})}
      {...(fullscreen ? { fullscreen: true } : {})}
    />
  );
  if (isVerbose) return asItIs;
  // Newer than the words that are taken apart below: the chat itself says what broke off, part by part.
  const said = (message as { readonly trouble?: SaidTrouble }).trouble;
  if (said !== undefined && !saysWho)
    return (
      <Box flexDirection="column" marginTop={underName ? 0 : 1}>
        <TroubleBlock
          theme={theme}
          word={said.head}
          what={said.what.replaceAll("`", "")}
          safe={[said.safe].filter((line) => line !== "")}
          keys={said.keys}
        />
      </Box>
    );
  const failure = saidFailure(message, text);
  const trouble =
    failure === undefined ? brokenCommand(message, text) : troubleOf(message, failure);
  if (trouble !== undefined)
    return (
      <Box flexDirection="column" marginTop={underName ? 0 : 1}>
        {saysWho ? (
          <Text color={theme.text} wrap="wrap">
            {aloud(trouble)}
          </Text>
        ) : (
          <TroubleBlock theme={theme} {...trouble} />
        )}
      </Box>
    );
  const lines = text.split("\n");
  if (saysWho || isJsonReceipt(text) || lines.some((line) => isJsonReceiptLine(line)))
    return asItIs;
  const isPrinted = /^sh-/u.test(message.id);
  const isAnswer = /^(?:cmd|sys-noboot)-/u.test(message.id);
  const filled = lines.filter((line) => line.trim() !== "");
  if (isPrinted || (isAnswer && filled.length > 2)) {
    const printed = isPrinted ? printedOf(text) : undefined;
    const rows = printed?.lines ?? lines;
    const title = isAnswer ? titleOf(rows) : undefined;
    const from =
      Math.max(
        0,
        rows.findIndex((line) => line.trim() !== ""),
      ) + (title === undefined ? 0 : 1);
    const rest = [...(isPrinted ? rows : atTheEdge(rows.slice(from)))];
    while (rest.length > 0 && rest[0]!.trim() === "") rest.shift();
    while (rest.length > 1 && rest.at(-1)!.trim() === "") rest.pop();
    return (
      <Box flexDirection="column" marginTop={underName ? 0 : 1}>
        <AnswerCard
          theme={theme}
          title={title}
          lines={rest}
          isLow={isLow || filled.length <= 2}
          isPlain={isPrinted}
          ended={printed?.ended}
        />
      </Box>
    );
  }
  const about = lines.length > MOST_NOTICE_LINES ? undefined : noticeWord(message.id);
  return (
    <Box flexDirection="column" marginTop={underName ? 0 : 1}>
      <NoticeRow
        theme={theme}
        text={
          isAnswer
            ? atTheEdge(lines).join("\n")
            : lines.length > MOST_NOTICE_LINES
              ? text
              : lines.map((line) => line.trim()).join("\n")
        }
        word={about?.word}
        tone={about?.isWarning === true ? "waits" : "bright"}
      />
    </Box>
  );
}
