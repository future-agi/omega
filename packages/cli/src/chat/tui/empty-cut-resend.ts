/**
 * Keeps the run's own resend of a cut answer to answers of which nothing had come.
 *
 * The full screen lets the run ask once more when a connection broke in the middle of an answer. The Future AGI gateway
 * may already have charged for the part that came, so once text, thinking or a tool call arrived, it is not asked again
 * by the run. A stream that only said it had begun brought nothing: without a second request the message would have no
 * answer at all.
 */
import {
  isModelStreamInterruptedError,
  isModelTransportRetriesExhausted,
  type ModelProvider,
  type ModelStreamEvent,
} from "@omega/core";
import { isPartOfAnswer } from "../answer-part.js";

/** Whether `event` brings a part of the answer. */
function bringsPart(event: ModelStreamEvent): boolean {
  if (event.kind === "model.stream.raw") return isPartOfAnswer(event.raw);
  return event.kind !== "model.stream.started" && event.kind !== "model.stream.retracted";
}

/**
 * An answer of `provider` that was cut after a part of it came tells the run not to send the request again. The
 * `stream` of `provider` is replaced.
 */
export function resendOnlyEmptyCuts(provider: ModelProvider): void {
  const { stream } = provider;
  if (stream === undefined) return;
  provider.stream = async function* (request) {
    let part = false;
    try {
      for await (const event of stream.call(provider, request)) {
        part ||= bringsPart(event);
        yield event;
      }
    } catch (error) {
      // When a layer below has already sent the request again, the run does not do so either.
      if (part && isModelStreamInterruptedError(error) && !isModelTransportRetriesExhausted(error))
        Object.defineProperty(error, "replaySafe", { value: false, configurable: true });
      throw error;
    }
  };
}
