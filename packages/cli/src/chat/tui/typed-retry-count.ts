/**
 * `--max-retries` over every vendor a message is sent to.
 *
 * Each vendor has a retry layer of its own, which would count from the start after the chat changed vendor. This counts
 * the requests of the running call below those layers, where they are really sent. Once the number is used up, the error
 * is final for each of them. Without a number nothing is counted or changed.
 *
 * A request that a vendor refused because of its key brought nothing and is charged by nobody. The first one of each
 * vendor is given back, so that the message can still return to the vendor it came from. Not with 0: that is one request.
 */
import {
  inModelCallResends,
  isModelTransportRetriesExhausted,
  markModelTransportFinal,
  MODEL_STREAM_STALLED_ERROR_CODE,
  modelErrorHttpStatus,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  unmarkModelTransportRetriesExhausted,
} from "@omega/core";
import { saysKeyRefused } from "../key-refused-words.js";
import { readWithin } from "../model-call-account.js";
import { hearSends } from "../model-sends.js";

export interface TypedRetryCount {
  /** A new count, for a call that nobody was sent yet. */
  beginCall(): void;
  /** A pass of the turn begins, and with it a new count, unless {@link TypedRetryCount.goOn} was called for it. */
  beginPass(): void;
  /** The next pass sends the same call to another vendor, or back to the first one. */
  goOn(): void;
  /** How many requests the call may still take, one that was given back for a refused key included. */
  left(): number;
  /** The same for a change to another vendor: what a refused key gave back does not pay for one. */
  leftForOther(): number;
  /** Whether the last request was given back. */
  isGivenBack(): boolean;
  /**
   * Counts what `provider` sends; its methods are replaced. `ownRetry`: it may send a request again itself. It is told
   * how many are left, and what it sends counts when its `fetch` reports it (see model-sends.ts). If that says nothing,
   * the number counts as used up when it gives up after a resend.
   */
  count(provider: ModelProvider, ownRetry: boolean): void;
}

/** Whether a vendor refused a request because of its key: 401, or another refusal that says so in words. */
function isKeyRefused(error: unknown): boolean {
  const status = modelErrorHttpStatus(error);
  if (status === 401) return true;
  if (status !== 400 && status !== 403) return false;
  return saysKeyRefused(error instanceof Error ? error.message : String(error));
}

/** Whether `event` says that a silent request is sent once more. */
const isSilenceResend = (event: ModelStreamEvent): boolean =>
  event.kind === "model.stream.retracted" &&
  event.metadata?.code === MODEL_STREAM_STALLED_ERROR_CODE;

export function createTypedRetryCount(options: {
  /** The number the person gave. */
  readonly most: () => number | undefined;
  /** Whether a request belongs to the running turn itself. */
  readonly isForeground: (request: ModelRequest) => boolean;
  /** Whether the last request that is left goes to another vendor after `error`. */
  readonly keepsLast: (error: unknown) => boolean;
}): TypedRetryCount {
  let sent = 0;
  let givenBack = 0;
  let lastGivenBack = false;
  let goesOn = false;
  /** The vendors that got a request of this call back. */
  const refusedKey = new Set<string>();
  const startAgain = (): void => {
    sent = 0;
    givenBack = 0;
  };
  /** Counts one call to a provider: as one request, or as those it reports. */
  const begin = () => {
    // A request that was given back takes none of the retries of the provider's own layer.
    const before = sent - givenBack;
    let reported = 0;
    sent += 1;
    lastGivenBack = false;
    const onSend = (): void => {
      reported += 1;
      if (reported > 1) sent += 1;
    };
    return {
      within: <T>(step: () => T): T => hearSends(onSend, () => inModelCallResends(before, step)),
      isReported: () => reported > 0,
      /** Whether the provider sent the call twice, `silences` of them because no answer came. */
      isOnlySilence: (silences: number) => silences === 1 && reported === 2,
    };
  };
  const judge = (
    error: unknown,
    most: number,
    provider: ModelProvider,
    unseenRetry: boolean,
    onlySilence = false,
  ) => {
    if (unseenRetry && isModelTransportRetriesExhausted(error)) sent = most + 1;
    else lastGivenBack = most > 0 && isKeyRefused(error) && !refusedKey.has(provider.id);
    if (lastGivenBack) {
      refusedKey.add(provider.id);
      givenBack += 1;
    }
    const last = sent > most + givenBack || (sent === most && options.keepsLast(error));
    if (last) return markModelTransportFinal(error, sent > 1);
    // Without a number the second request after a silence is no retry that was spent, and the run may still send a cut
    // answer again. With one it is the same as long as some are left.
    if (onlySilence) unmarkModelTransportRetriesExhausted(error);
    return error;
  };
  const left = (extra: number): number => {
    const most = options.most();
    return most === undefined ? Number.POSITIVE_INFINITY : Math.max(0, most + 1 + extra - sent);
  };
  return {
    beginCall() {
      startAgain();
      refusedKey.clear();
      goesOn = false;
    },
    beginPass() {
      if (!goesOn) startAgain();
      goesOn = false;
      lastGivenBack = false;
    },
    goOn() {
      goesOn = true;
    },
    left: () => left(givenBack),
    leftForOther: () => left(0),
    isGivenBack: () => lastGivenBack,
    count(provider, ownRetry) {
      const { generate, stream } = provider;
      provider.generate = async (request) => {
        const most = options.most();
        if (most === undefined || !options.isForeground(request))
          return generate.call(provider, request);
        const call = begin();
        try {
          const response = await call.within(() => generate.call(provider, request));
          startAgain();
          return response;
        } catch (error) {
          throw judge(error, most, provider, ownRetry && !call.isReported());
        }
      };
      if (stream === undefined) return;
      provider.stream = async function* (request) {
        const most = options.most();
        if (most === undefined || !options.isForeground(request)) {
          yield* stream.call(provider, request);
          return;
        }
        const call = begin();
        let silences = 0;
        try {
          for await (const event of readWithin(call.within, () => stream.call(provider, request))) {
            if (isSilenceResend(event)) silences += 1;
            yield event;
          }
          startAgain();
        } catch (error) {
          const unseen = ownRetry && !call.isReported();
          throw judge(error, most, provider, unseen, call.isOnlySilence(silences));
        }
      };
    },
  };
}
