/** What a chat sends again when a model call fails. One place, for every provider and every way to chat. */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createRetryingModelProvider,
  isRetryingModelProvider,
  markModelTransportFinal,
  namedModelRetries,
  type ModelProvider,
  type ModelRequest,
  type ModelRetryOptions,
  type ModelStreamEvent,
  withRefusedRetry,
} from "@omega/core";
import { readWithin } from "./model-call-account.js";
import { DEFAULT_CHAT_MAX_RETRIES, isTransientChatError, retryDelayMs } from "./retry-policy.js";
import { contentToText } from "./utils.js";

/** One model call of a script: `-p`, a question as an argument, piped input or `--json`. */
interface ScriptCall {
  /** The most this call is sent again, for whatever reason. */
  readonly most: number;
  readonly signal: AbortSignal | undefined;
  /** How often each provider was sent the call; a fallback has more than one. */
  readonly sent: Map<ModelProvider, number>;
  /** How often the provider asked last was sent the call. */
  sends: number;
  /** Set when that provider's answer broke off part-way and the call may still be sent again. */
  cut: { readonly error: unknown } | undefined;
}

const scriptCall = new AsyncLocalStorage<ScriptCall>();

/** How often the requests of a run may still be sent again, all together. */
const resendsLeft = new AsyncLocalStorage<{ left: number }>();

/** `run`, whose model requests are sent again `most` times in all at the most; undefined leaves each request its own count. */
export function withResendLimit<T>(most: number | undefined, run: () => T): T {
  return most === undefined ? run() : resendsLeft.run({ left: most }, run);
}

const isAnswerText = (event: ModelStreamEvent): boolean =>
  event.kind === "model.stream.delta" && contentToText(event.content).length > 0;

/**
 * Ends a call whose answer broke off after its first text: `error` leaves `leaf` marked final, which every layer above
 * respects (the retry wrapper, the resend after a stalled stream, the runtime's own retry and the turn loop). A line
 * chat at a terminal stops there, because printed text cannot be taken back.
 *
 * In a script it also counts what is really sent, below every retry: once a call was sent `most` times again, its error
 * is final whatever it was, so all reasons to send again share one count. `leaf` must be a wrapper the chat owns,
 * because its `stream` is replaced.
 */
export function sendOnceAfterText(leaf: ModelProvider): void {
  const stream = leaf.stream;
  if (stream === undefined) return;
  leaf.stream = async function* (request) {
    const call = scriptCall.getStore();
    if (call !== undefined) {
      call.sends = (call.sent.get(leaf) ?? 0) + 1;
      call.sent.set(leaf, call.sends);
      call.cut = undefined;
    }
    let begun = false;
    let whole = false;
    try {
      for await (const event of stream.call(leaf, request)) {
        if (event.kind === "model.stream.completed") whole = true;
        // Part of a tool call is a part of the answer too. It is not printed, so only a script asks.
        if (
          isAnswerText(event) ||
          (call !== undefined &&
            (event.kind === "model.stream.tool_call" ||
              event.kind === "model.stream.tool_call_delta"))
        )
          begun = true;
        yield event;
      }
    } catch (error) {
      const limit = resendsLeft.getStore();
      const spent =
        (call !== undefined && call.sends > call.most) || (limit !== undefined && limit.left <= 0);
      if (limit !== undefined) limit.left -= 1;
      if (call !== undefined && begun && !whole && !spent)
        call.cut = isTransientChatError(error) ? { error } : undefined;
      throw begun || spent ? markModelTransportFinal(error, (call?.sends ?? 1) > 1) : error;
    }
  };
}

const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted === true) done();
  });

/**
 * A script's output is read after it ended, so an answer that broke off part-way is worth asking for again: `provider`
 * sends the call once more, up to `most` times with every other reason to do so, and withdraws the part that came.
 * `provider` must be a wrapper the chat owns, because its methods are replaced.
 */
function resendCutAnswers(
  provider: ModelProvider,
  most: number,
  options: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume">,
): ModelProvider {
  const { generate, stream } = provider;
  const open = (signal: AbortSignal | undefined): ScriptCall => ({
    most,
    signal,
    sent: new Map(),
    sends: 0,
    cut: undefined,
  });
  provider.generate = (request) =>
    scriptCall.run(open(request.signal), () => generate.call(provider, request));
  if (stream === undefined) return provider;
  provider.stream = async function* (request) {
    const call = open(request.signal);
    for (;;) {
      try {
        yield* readWithin(
          (step) => scriptCall.run(call, step),
          () => stream.call(provider, request),
        );
        return;
      } catch (error) {
        const { metadata } = request;
        const onlyOnce =
          metadata !== undefined &&
          Object.hasOwn(metadata, "idempotent") &&
          metadata.idempotent === false;
        if (call.cut === undefined || onlyOnce || request.signal?.aborted === true) throw error;
        const retry = call.sends;
        const delayMs = retryDelayMs(retry);
        options.onRetry?.({ attempt: retry, delayMs, error: call.cut.error, request });
        await (options.sleep?.(delayMs) ?? pause(delayMs, request.signal));
        if (request.signal?.aborted) throw error;
        options.onRetryResume?.({ attempt: retry, request });
        yield {
          kind: "model.stream.retracted",
          metadata: {
            reason: STREAM_CUT_AFTER_OUTPUT_REASON,
            resent_after_output_cut: true,
            providerId: provider.id,
            retry,
            maxRetries: most,
          },
        };
      }
    }
  };
  return provider;
}

/** True for the event that withdraws the part of an answer that broke off, before the call is sent again. */
export function isCutAnswerWithdrawn(event: ModelStreamEvent): boolean {
  return (
    event.kind === "model.stream.retracted" &&
    event.metadata?.reason === STREAM_CUT_AFTER_OUTPUT_REASON
  );
}
const STREAM_CUT_AFTER_OUTPUT_REASON = "stream_cut_after_output";

/**
 * The random part of a wait in the full screen: from 0.6 to the whole of its step (0.5, 1 and 2 s). The shortest waits
 * add up to 2.1 s, so the last try comes after an outage of two seconds, and helper agents that were refused together do
 * not ask again together.
 */
export const mostOfStep = (): number => 0.6 + 0.4 * Math.random();
/**
 * What the retry around a chat's provider sends again, in full screen, line mode and `--json`, on every provider: a
 * refused request, a 5xx, a dropped connection, a timeout, and an answer that ended before any of it arrived. The
 * wrapper asks this only while nothing of the answer was shown.
 *
 * A connection the server closed or reset is waited out longer than the rest: those tries are spread over 8 to 10 s, so
 * that they outlast a server that restarts. A caller that asks for waits without a random part keeps its own.
 */
export function chatModelRetryOptions(options: ModelRetryOptions): ModelRetryOptions {
  return withRefusedRetry({
    random: mostOfStep,
    ...options,
    resendStreamCutBeforeOutput: true,
    resendGatewayErrorStatus: true,
    connectionBackoff: { includeCallerRule: options.jitter !== "none" },
    isAdditionalReplaySafe: isTransientChatError,
  });
}

/**
 * `provider` with the retry of a line mode or `--json` chat around it: `--max-retries` is the most one request is sent
 * again. The wrapper counts, and an error it lets through is final to the runtime's own retry and to the turn loop, so
 * no second count runs on top. That is also why it is there with 0: the one request that failed is the last.
 *
 * The waits are the whole 0.5, 1 and 2 s, never a random part: that can be over in a moment, and a script would lose its
 * answer to an outage of a second. (`random` is for a 502, 503, 504 or an early end, which wait a random part whatever
 * `jitter` says.)
 *
 * A provider that brings its own retry (the gateway) keeps its count until the user gives one.
 *
 * With `script` an answer that broke off part-way is sent again too, inside the same count. The gateway and the built-in
 * Bedrock are the exceptions: they may already have charged for the part, so they are not asked again.
 */
export function withLineModelRetry(
  provider: ModelProvider,
  maxRetries: number | undefined,
  {
    script = false,
    ...options
  }: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume"> & {
    readonly script?: boolean;
  },
): ModelProvider {
  if (maxRetries === undefined && isRetryingModelProvider(provider)) return provider;
  // `bedrock:` as in isBuiltInBedrockProvider (bedrock-backend.ts), which would load the whole route here.
  const resendsCut =
    script && provider.route?.providerId !== "gateway" && !provider.id.startsWith("bedrock:");
  const most = maxRetries ?? DEFAULT_CHAT_MAX_RETRIES;
  const retrying = createRetryingModelProvider(
    provider,
    chatModelRetryOptions({
      ...(resendsCut ? countedInScriptCall(options) : options),
      jitter: "none",
      random: () => 1 - Number.EPSILON,
      ...(maxRetries === undefined ? { maxRetries: most } : namedModelRetries(most)),
    }),
  );
  return resendsCut ? resendCutAnswers(retrying, most, options) : retrying;
}

/** The wrapper counts from 1 again after a cut answer. What it reports and how long it waits follow the whole call. */
function countedInScriptCall(
  options: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume">,
): Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume"> {
  const sends = (attempt: number): number => Math.max(attempt, scriptCall.getStore()?.sends ?? 0);
  return {
    sleep: (ms) => {
      const wait = Math.max(ms, retryDelayMs(sends(1)));
      return options.sleep?.(wait) ?? pause(wait, scriptCall.getStore()?.signal);
    },
    onRetry: (info) => options.onRetry?.({ ...info, attempt: sends(info.attempt) }),
    onRetryResume: (info) => options.onRetryResume?.({ ...info, attempt: sends(info.attempt) }),
  };
}

/** Told when a request of the current turn waits to be sent again, and when that wait is over. */
export interface TurnResendListener {
  /** `retry` counts from 1 for each request. */
  waiting(retry: number, error: unknown): void;
  resumed(retry: number): void;
}
export interface TurnResends extends Pick<ModelRetryOptions, "onRetry" | "onRetryResume"> {
  /** Listens until the returned function is called. One turn listens at a time. */
  listen(listener: TurnResendListener): () => void;
}
/** Passes the wrapper's retries on to the turn that is running; `ofTurn` tells its requests from a helper agent's. */
export function createTurnResends(ofTurn: (request: ModelRequest) => boolean): TurnResends {
  let current: TurnResendListener | undefined;
  return {
    onRetry: ({ attempt, error, request }) => {
      if (ofTurn(request)) current?.waiting(attempt, error);
    },
    onRetryResume: ({ attempt, request }) => {
      if (ofTurn(request)) current?.resumed(attempt);
    },
    listen(listener) {
      current = listener;
      return () => {
        if (current === listener) current = undefined;
      };
    },
  };
}

type WaitCallbacks = Required<Pick<ModelRetryOptions, "onRetry" | "onRetryResume">>;
const innerWaits = new AsyncLocalStorage<WaitCallbacks>();
/** For a provider that keeps a retry of its own inside: tells its waits to the chat whose call it is. */
export const tellChatOfWaits: WaitCallbacks = {
  onRetry: (info) => innerWaits.getStore()?.onRetry(info),
  onRetryResume: (info) => innerWaits.getStore()?.onRetryResume(info),
};
/**
 * `provider`, with the waits of a retry inside it told to `callbacks`; see {@link tellChatOfWaits}. It must be a wrapper
 * the chat owns, because its methods are replaced.
 */
export function hearInnerWaits(provider: ModelProvider, callbacks: WaitCallbacks): ModelProvider {
  const { generate, stream } = provider;
  const within = <T>(step: () => T): T => innerWaits.run(callbacks, step);
  provider.generate = (request) => within(() => generate.call(provider, request));
  if (stream !== undefined)
    provider.stream = (request) => readWithin(within, () => stream.call(provider, request));
  return provider;
}
