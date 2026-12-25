import { randomUUID } from "node:crypto";
import {
  isModelStreamInterruptedError,
  modelStreamStalledEnvelopeOf,
  transientModelErrorClass,
} from "@omega/core";
/** What a chat says when an answer it was showing was cut off. The part shown is kept in the session, so both ways on work. */
export const CUT_ANSWER_HEADLINE = "The connection dropped before the answer was complete.";
/** The headline for the failure `message`: an answer that went silent twice did not end with a dropped connection. */
export const cutAnswerHeadline = (message: string): string =>
  / attempts, each stalled\)/u.test(message)
    ? "The provider stopped answering twice, so the answer is not complete."
    : CUT_ANSWER_HEADLINE;
export const CUT_ANSWER_NEXT = 'Type "continue" to go on from there, or /retry to ask again.';
export const CUT_ANSWER_KEPT = `The part shown above is kept. ${CUT_ANSWER_NEXT}`;
const DROPPED: ReadonlySet<string> = new Set([
  "stream_interrupted",
  "connection_reset",
  "socket_hang_up",
  "socket_timeout",
]);
/**
 * True when `error` ended an answer that had begun: its stream broke off, ended without its end mark or went silent. An
 * answer the provider ended with an error of its own is not one.
 */
export function isAnswerCutError(error: unknown): boolean {
  return (
    isModelStreamInterruptedError(error) ||
    modelStreamStalledEnvelopeOf(error) !== undefined ||
    DROPPED.has(transientModelErrorClass(error) ?? "")
  );
}
/** The text of a cut answer that was withdrawn while the request was sent again, and where in the turn's text it began. */
export interface WithdrawnCutAnswer {
  readonly from: number;
  readonly text: string;
}
/** What to keep when the answer that replaced a cut one was cut as well: the longer of the two parts. */
export function longerCutAnswer(
  before: WithdrawnCutAnswer | undefined,
  now: WithdrawnCutAnswer,
): WithdrawnCutAnswer {
  return before?.from === now.from && before.text.length > now.text.length ? before : now;
}
/**
 * The turn's text once the request that replaced a cut answer has failed too: with the longer of the two parts.
 * `undefined` when what is there is the longer one.
 */
export function restoreCutAnswer(
  accumulated: string,
  withdrawn: WithdrawnCutAnswer | undefined,
): string | undefined {
  if (withdrawn === undefined || accumulated.length < withdrawn.from) return undefined;
  if (accumulated.slice(withdrawn.from).trim().length >= withdrawn.text.trim().length)
    return undefined;
  return accumulated.slice(0, withdrawn.from) + withdrawn.text;
}

/** Where {@link putBackCutAnswer} shows the text. */
export interface CutAnswerScreen {
  onMessage(message: {
    readonly id: string;
    readonly role: "system";
    readonly text: string;
    readonly liveStream: "discard";
  }): void;
  onStreamDelta(text: string): void;
}
/**
 * Puts the longer part of a cut answer back on `screen` when the answer that was to replace it did not come, and returns
 * the turn's text with it. `accumulated` comes back as it is when it holds the longer part already, or when text after
 * the cut was `settled` above the live region and can no longer be replaced.
 */
export function putBackCutAnswer(
  accumulated: string,
  settled: number,
  withdrawn: WithdrawnCutAnswer | undefined,
  screen: CutAnswerScreen,
  notice = "The answer was cut again; the longer part of the two is shown.",
): string {
  if (withdrawn === undefined || settled > withdrawn.from) return accumulated;
  const restored = restoreCutAnswer(accumulated, withdrawn);
  if (restored === undefined) return accumulated;
  const shorterShown = accumulated.length > withdrawn.from;
  if (shorterShown)
    screen.onMessage({
      id: `stream-restored-${randomUUID()}`,
      role: "system",
      text: notice,
      liveStream: "discard",
    });
  screen.onStreamDelta(restored.slice(shorterShown ? settled : accumulated.length));
  return restored;
}
