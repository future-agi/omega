import { Box, Text, useInput } from "ink";
import { useEffect, useRef, useState } from "react";
import { answerInWords, saysNo, saysStop } from "../../answer-words.js";
import {
  ENTER_KEY,
  QUESTION_NEW_MS,
  QuestionKeys,
  type QuestionInput,
} from "../consent-gesture.js";
import { asAnswerKey, lastAnsweringKey } from "../terminal-input-guard.js";
import type { WithTheme } from "../types.js";
import { approvalTypedRow } from "./approval-card-text.js";
import { enterAgainNotice, keyArrivedNotice, keyNotUsedNotice, youWereTyping } from "./approval-keys.js";
import { CHOICE_HINT, ChoiceHint, markOf } from "./choice-hint.js";
import { usePaintAtOnce, usePromptClock } from "./use-shown-ms.js";

export interface YesNoQuestionProps extends WithTheme {
  readonly title: string;
  readonly question: string;
  /** What each answer does, in a few words. */
  readonly yes: string;
  readonly no: string;
  readonly columns: number;
  readonly onAnswer: (yes: boolean) => void;
  /** Text that was no answer goes to the message line. */
  readonly onStrayInput: (text: string) => void;
  /** What stands in the message line. */
  readonly draft: () => string;
}

/** "stop" and "cancel" are a no here: nobody who types them wants the question to stay. */
const answerOf = (text: string): "yes" | "no" | undefined =>
  answerInWords(text) ?? (saysNo(text) || saysStop(text) ? "no" : undefined);

/** A question of Omega with a yes and a no, for what cannot be taken back. Its keys are those of the approval card. */
export function YesNoQuestion({
  theme,
  title,
  question,
  yes,
  no,
  columns,
  onAnswer,
  onStrayInput,
  draft,
}: YesNoQuestionProps) {
  const [marked, setMarked] = useState<"yes" | "no">("no");
  const markedRef = useRef(marked);
  const [line, setLine] = useState("");
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const clock = usePromptClock(`${title} ${question}`);
  const keysInWords = CHOICE_HINT;
  const answered = useRef(false);
  const answer = (said: "yes" | "no"): true => {
    if (answered.current) return true;
    answered.current = true;
    keys.dropWaiting();
    clock.answered();
    onAnswer(said === "yes");
    return true;
  };
  /** What `text` with Enter does. */
  const doesOf = (text: string): string => {
    const said = text.trim() === "1" ? "yes" : answerOf(text);
    return said === undefined ? "kept for your message" : said === "yes" ? yes : no;
  };
  const say = (text: string | undefined): false => {
    setNotice(text);
    return false;
  };
  const onInput = (input: QuestionInput): boolean => {
    if (input.kind !== "message" && input.kind !== "erase") clock.tookKey();
    switch (input.kind) {
      case "line":
        setLine(keys.line);
        if (keys.standing() === "1") return say(youWereTyping("1", `Enter twice: ${yes}`));
        return say(keys.pressed() === "1" ? keyArrivedNotice("1", yes, columns, draft().trim().length === 0) : undefined);
      case "message":
        onStrayInput(input.text);
        return say(keyNotUsedNotice("", "typing", keysInWords));
      case "key":
        return input.key === "1"
          ? answer("yes")
          : say(`there is no ${input.key} here · ${keysInWords}`);
      case "words": {
        const said = answerOf(input.text);
        keys.line = "";
        setLine("");
        if (said !== undefined) return answer(said);
        onStrayInput(input.text);
        return say(keyNotUsedNotice(ENTER_KEY, "typing", keysInWords));
      }
      case "again":
        setLine(keys.line);
        return say(enterAgainNotice(doesOf(input.text)));
      case "enter":
        return answer(markedRef.current);
      case "esc":
        return answer("no");
      case "move":
        markedRef.current = input.delta < 0 ? "yes" : "no";
        setMarked(markedRef.current);
        return say(undefined);
      case "unused":
        return say(keyNotUsedNotice(input.key, input.why, keysInWords));
      default:
        return false;
    }
  };
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const latest = useRef(onInput);
  latest.current = onInput;
  const keysRef = useRef<QuestionKeys>(undefined);
  keysRef.current ??= new QuestionKeys({
    shownMs: clock.shownMs,
    newForMs: () => QUESTION_NEW_MS,
    typing: clock.typing,
    writing: clock.writing,
    wroteOn: clock.wroteOn,
    typedOn: clock.typedOn,
    begun: () => draftRef.current().trim().length > 0,
    sinceSameKey: clock.sinceSameKey,
    asksAgain: (text) => text === "1" || answerOf(text) !== undefined,
    answeredLast: () => lastAnsweringKey(Number.POSITIVE_INFINITY), // it asks about what cannot be taken back
    isKey: (key) => /^\d$/u.test(key),
    on: (input) => latest.current(input),
  });
  const keys = keysRef.current;
  useEffect(
    () => () => {
      keys.clear();
    },
    [keys],
  );
  useInput((ch, inkKey) => {
    const key = asAnswerKey(inkKey, ch);
    if (key.ctrl === true && ch === "c") {
      clock.tookKey();
      answer("no");
      return;
    }
    keys.press(ch, key);
  });
  usePaintAtOnce(JSON.stringify([marked, line, notice]));
  const does = doesOf(line);
  const twice = draft().trim().length > 0 && does !== doesOf("") && notice === undefined;
  const row = (said: "yes" | "no", words: string) => (
    <Text color={theme.text} bold={marked === said}>
      <Text color={theme.accentBright}>{markOf(marked === said)}</Text>
      {`${words.slice(0, 1).toUpperCase()}${words.slice(1)}`}
    </Text>
  );
  return (
    <Box flexDirection="column" paddingX={2} marginTop={1}>
      <Text color={theme.text} bold>
        {title}
      </Text>
      <Text color={theme.text}>{question}</Text>
      <Box flexDirection="column" marginTop={1}>
        {row("yes", yes)}
        {row("no", no)}
      </Box>
      <Box marginTop={1}>
        {line.trim().length > 0 || notice !== undefined ? (
          <Text color={theme.warn}>
            {line.trim().length > 0
              ? `${approvalTypedRow(line, Math.max(8, columns - 40))}  ${notice ?? `Enter${twice ? " twice" : ""}: ${does}`}`
              : notice}
          </Text>
        ) : (
          <ChoiceHint theme={theme} />
        )}
      </Box>
    </Box>
  );
}
