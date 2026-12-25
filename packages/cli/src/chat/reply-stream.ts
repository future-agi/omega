import type { ModelStreamEvent } from "@omega/core";
import { type KnownValueStream, knownValueStream } from "../environment-variable-name.js";

/**
 * The replies of a turn on their way to a plain chat, with known values hidden. A reply that was cut at the output limit
 * goes on in the next one, so a value the cut divides is still one: its start waits until the next reply comes, and a
 * next reply that is asked for again starts from there again.
 *
 * Each function gives what can be written now.
 */
export interface ReplyStream {
  push(text: string): string;
  /** `event` ends the text of a reply, or a part of it. */
  settled(event: ModelStreamEvent): string;
  /** A model call begins. */
  requested(): string;
  /** What the run says of the reply it got. It comes before or after the reply's `model.stream.completed`. */
  responded(reply: { readonly cut: boolean; readonly toolCalls: boolean }): string;
  /** The reply broke off. Call it before a line about that is written. */
  brokeOff(): string;
  /** Nothing of the reply may be used: what waits of it is not written. */
  drop(): void;
  /** The turn is over. */
  end(): string;
}

export function replyStream(known: KnownValueStream = knownValueStream()): ReplyStream {
  let completed = false;
  let goesOn: boolean | undefined;
  let hasText = false;
  let backToCut: (() => void) | undefined;
  const settle = (): string => (completed && goesOn === false ? known.end() : "");
  const brokeOff = (): string => {
    if (backToCut !== undefined && !hasText) return "";
    const rest = known.end(true);
    backToCut?.();
    hasText = false;
    return rest;
  };
  return {
    push(text) {
      hasText ||= text.trim() !== "";
      return known.push(text);
    },
    settled(event) {
      if (event.kind === "model.stream.completed") {
        completed = true;
        return settle();
      }
      if (event.kind !== "model.stream.retracted") {
        backToCut = undefined;
        return known.end();
      }
      if (!isAnswerWrittenAgain(event)) return brokeOff();
      // The withdrawn part is an earlier one, and this reply does not go on with it.
      backToCut = undefined;
      return hasText ? "" : known.end(true);
    },
    requested() {
      const rest = goesOn === true ? "" : known.end();
      if (goesOn === true) known.cut();
      backToCut = goesOn === true ? known.mark() : undefined;
      goesOn = undefined;
      completed = hasText = false;
      return rest;
    },
    responded({ cut, toolCalls }) {
      // A reply without text leaves a cut answer open: the next call goes on with it.
      goesOn = !toolCalls && (cut || (backToCut !== undefined && !hasText));
      return settle();
    },
    brokeOff,
    drop() {
      known.end();
      backToCut?.();
      hasText = false;
    },
    end: () => known.end(goesOn === true || !completed),
  };
}

/** True for the withdrawal of an earlier part of the answer, because the reply that should go on with it wrote all of it. */
export function isAnswerWrittenAgain(event: ModelStreamEvent): boolean {
  return (
    event.kind === "model.stream.retracted" &&
    event.metadata?.reason === "output_truncation" &&
    event.metadata.verdict === "replaced"
  );
}
