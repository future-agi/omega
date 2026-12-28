// What a LangGraph graph asked with interrupt(value), on the card where the person answers: a string as it is; an object's
// `question` (else `ask`) in words with its other fields beneath; any other value as indented JSON. A graph often sends the
// text to approve inside that value, so nothing is cut: a long value folds behind "Show all" (ValueBlock).

import type { ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ValueBlock } from "../story/ValueBlock.js";
import { isLangGraphWait } from "./answer-schema.js";
import { MAX_QUESTION_CHARACTERS } from "./decision-words.js";

const valueText = (value: unknown): string =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));

/** The question in words, when the graph sent one, and the rest of what it sent as text; undefined when it sent nothing. */
export function langGraphAsk(
  input: unknown,
): { readonly question?: string; readonly rest?: string } | undefined {
  if (input === null || input === undefined || (typeof input === "string" && input.trim() === ""))
    return undefined;
  if (typeof input === "string") return { question: input };
  if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const named = ["question", "ask"].find(
      (key) =>
        Object.hasOwn(record, key) && typeof record[key] === "string" && record[key].trim() !== "",
    );
    if (named !== undefined) {
      const rest = Object.keys(record)
        .filter((key) => key !== named)
        .map((key) => `${key}: ${valueText(record[key])}`);
      return {
        question: record[named] as string,
        ...(rest.length === 0 ? {} : { rest: rest.join("\n") }),
      };
    }
  }
  return { rest: valueText(input) };
}

/** Nothing for a wait that is not a LangGraph interrupt: its input is what led to it, which the card quotes already. */
export function LangGraphQuestion({
  interrupt,
  inLangGraphEntry,
}: {
  readonly interrupt: StudioInterrupt;
  readonly inLangGraphEntry: boolean | undefined;
}): ReactElement | null {
  const ask =
    interrupt.kind === "wait" && isLangGraphWait(interrupt, inLangGraphEntry)
      ? langGraphAsk(interrupt.input)
      : undefined;
  if (ask === undefined) return null;
  return (
    <div className="decision-question" data-testid="decision-question">
      {ask.question !== undefined &&
        (ask.question.length > MAX_QUESTION_CHARACTERS ? (
          <ValueBlock label="The question" text={ask.question} />
        ) : (
          <>
            <span className="field-label">The question</span>
            <p className="decision-question-words" data-testid="decision-question-text">
              {ask.question}
            </p>
          </>
        ))}
      {ask.rest !== undefined && (
        <ValueBlock
          label={ask.question === undefined ? "The question" : "Sent with the question"}
          text={ask.rest}
        />
      )}
    </div>
  );
}
