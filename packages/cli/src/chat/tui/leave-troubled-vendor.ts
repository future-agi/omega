/**
 * When the full screen goes to another vendor in the middle of a call.
 *
 * A vendor that answers 429 or a server error is asked again first. If the call then goes silent, is cut or loses its
 * connection, the next request goes to the other vendor: after a 429 always, because the limit goes on, and after a server
 * error only where the first vendor would not be asked again. Such an error often passes by itself, and the other vendor may
 * be down too. A part of the answer that is on the screen is withdrawn before the change: a turn that shows text is not sent
 * to another vendor.
 */
import {
  isTransientModelError,
  markModelTransportFinal,
  type ModelProvider,
  type ModelRequest,
  modelErrorHttpStatus,
  modelStreamStalledEnvelopeOf,
} from "@omega/core";
import { contentToText } from "../utils.js";
import { STREAM_CUT_AFTER_OUTPUT_REASON } from "./live-controller-stream-draft.js";
import { transportReplayForbidden } from "./turn-retry.js";

/** What a vendor's own answers of one call, 429 or a server error, say about its next failure. */
export class VendorTrouble {
  private said: "nothing" | "server error" | "limit" = "nothing";
  /** Whether the request before this one went silent after a part of its answer. */
  private silent = false;

  /** Notes how a request failed. */
  note(error: unknown): void {
    const status = modelErrorHttpStatus(error);
    if (status === 429) this.said = "limit";
    else if (status !== undefined && status >= 500 && this.said === "nothing")
      this.said = "server error";
  }

  /**
   * Whether the call goes to the other vendor after `error`. `shown`: a part of the answer was on the screen. `asks`: the
   * person is asked first, because the other vendor charges for each request and this one does not. A "no" ends the
   * message, so that too comes only where this vendor would not be asked again. `once`: a request that goes silent after a
   * part of its answer is repeated only once.
   */
  leaves(error: unknown, shown: boolean, asks: boolean, once: boolean): boolean {
    const isSilent = modelStreamStalledEnvelopeOf(error) !== undefined;
    const isSecond = isSilent && shown && this.silent;
    this.silent = isSilent && shown;
    if (this.said === "nothing" || !isBrokenCall(error)) return false;
    if (this.said === "limit" && !asks) return true;
    return shown && (!isSilent || (once && isSecond));
  }
}

/**
 * Whether a call brought no whole answer and no refusal: it went silent, was cut or lost its connection. Not when its error
 * says that the message may not be sent again to anyone: the chat then keeps the part that came.
 */
export function isBrokenCall(error: unknown): boolean {
  if (transportReplayForbidden(error)) return false;
  return (
    modelStreamStalledEnvelopeOf(error) !== undefined ||
    (modelErrorHttpStatus(error) === undefined && isTransientModelError(error))
  );
}

/**
 * Ends the call of `provider` for every layer above it when `leaves` says so for its error, so that the turn can go to the
 * other vendor. `leaves` is asked for at the start of each request; undefined for one that never leaves. The methods of
 * `provider` are replaced.
 */
export function leaveTroubledVendor(
  provider: ModelProvider,
  leaves: (request: ModelRequest) => ((error: unknown, shown: boolean) => boolean) | undefined,
): void {
  const { generate, stream } = provider;
  provider.generate = async (request) => {
    const goes = leaves(request);
    try {
      return await generate.call(provider, request);
    } catch (error) {
      throw goes?.(error, false) === true ? markModelTransportFinal(error, true) : error;
    }
  };
  if (stream === undefined) return;
  provider.stream = async function* (request) {
    const goes = leaves(request);
    let text = false;
    try {
      for await (const event of stream.call(provider, request)) {
        if (event.kind === "model.stream.delta" && contentToText(event.content).length > 0)
          text = true;
        yield event;
      }
    } catch (error) {
      if (goes?.(error, text) !== true) throw error;
      if (text)
        yield {
          kind: "model.stream.retracted",
          metadata: { reason: STREAM_CUT_AFTER_OUTPUT_REASON, providerId: provider.id },
        };
      throw markModelTransportFinal(error, true);
    }
  };
}
