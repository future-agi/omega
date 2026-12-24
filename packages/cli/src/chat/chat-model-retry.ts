/** What a chat sends again when a model call fails. One place, for every provider and every way to chat. */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createRetryingModelProvider,
  isModelStreamStalledError,
  isRetryingModelProvider,
  MODEL_STREAM_STALL_RETRY_STATUS,
  MODEL_STREAM_STALLED_ERROR_CODE,
  markModelTransportFinal,
  ModelStreamStalledError,
  modelStreamStalledEnvelopeOf,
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

/** One model call of a line chat, or of a script: `-p`, a question as an argument, piped input or `--json`. */
interface LineCall {
  /** Whether it is a script's, whose output is read after it ended. */
  readonly script: boolean;
  /** Whether text of the answer is on the screen. Many chats print an answer only once it is whole. */
  readonly printed: () => boolean;
  /** The most this call is sent again, for whatever reason. */
  readonly most: number;
  /** Whether the user gave that number. If not, the resend after a request that went silent comes on top of it. */
  readonly given: boolean;
  readonly signal: AbortSignal | undefined;
  /** How often each provider was sent the call; a fallback has more than one. */
  readonly sent: Map<ModelProvider, number>;
  /** How often the provider asked last was sent the call, less what comes on top of `most`. */
  sends: number;
  /** The providers whose last request went silent. Such a request may be charged, so two in a row end the call. */
  readonly silent: Set<ModelProvider>;
  /** The providers whose last request went silent, also after a part of the answer. */
  readonly stalled: Set<ModelProvider>;
  /** The providers whose answers went silent after a part of them had come, with no other failure in between. */
  readonly stoppedAnswering: Set<ModelProvider>;
  /** Requests that went silent after some text and are not in `sends`. The waits count them. */
  uncounted: number;
  /**
   * Set when that provider's answer broke off part-way and the call may still be sent again. `silent` is for a request
   * that brought nothing at all.
   */
  cut: { readonly error: unknown; readonly silent: boolean } | undefined;
  /** Whether an answer was cut under the present retry wrapper. It then ends the call at the next refused request. */
  wasCut: boolean;
}

const lineCall = new AsyncLocalStorage<LineCall>();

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
 * chat at a terminal stops there when the text was printed, because printed text cannot be taken back.
 *
 * For a call of {@link resendCutAnswers} it also counts what is really sent, below every retry: once a call was sent
 * `most` times again, its error is final whatever it was, so all reasons to send again share one count. Only without a
 * number from the user the one resend of a request that went silent is not in the count. An answer that was cut while the model
 * was still thinking is noted as cut as well: the retry wrapper sends that one again at most once. So is a request that
 * brought nothing at all: the wrapper sends it again only once, and never when it names tools that the vendor runs.
 * Without a number from the user an answer that goes silent after a part of it is asked for once more: when the next one
 * does the same, the call ends. Each of them takes minutes and may be charged. Another failure in between starts that again.
 * An approval of a remote tool is not repeated by that: it goes out only after a part of the answer has come.
 * `leaf` must be a wrapper the chat owns, because its `stream` is replaced.
 */
export function sendOnceAfterText(leaf: ModelProvider): void {
  const stream = leaf.stream;
  if (stream === undefined) return;
  leaf.stream = async function* (request) {
    const call = lineCall.getStore();
    if (call !== undefined) {
      call.sends = (call.sent.get(leaf) ?? 0) + 1;
      call.sent.set(leaf, call.sends);
      call.cut = undefined;
    }
    let text = false;
    let begun = false;
    let arrived = false;
    let whole = false;
    try {
      for await (const event of stream.call(leaf, request)) {
        if (event.kind === "model.stream.completed") whole = true;
        if (event.kind !== "model.stream.started") arrived = true;
        if (isAnswerText(event)) text = true;
        // Part of a tool call is a part of the answer too. It is not printed.
        if (
          text ||
          (call !== undefined &&
            (event.kind === "model.stream.tool_call" ||
              event.kind === "model.stream.tool_call_delta"))
        )
          begun = true;
        yield event;
      }
    } catch (caught) {
      const stalled = modelStreamStalledEnvelopeOf(caught) !== undefined;
      const silent = !begun && stalled;
      // Of several answers in a row that went silent after their first text, only the first is not in the count.
      const free = silent || (stalled && call?.stalled.has(leaf) === false);
      if (call !== undefined && free && !call.given) {
        call.sent.set(leaf, (call.sends -= 1));
        if (!silent) call.uncounted += 1;
      }
      if (stalled) call?.stalled.add(leaf);
      else call?.stalled.delete(leaf);
      const stoppedTwice =
        begun && stalled && call?.given === false && call.stoppedAnswering.has(leaf);
      if (begun && stalled) call?.stoppedAnswering.add(leaf);
      else if (!stalled) call?.stoppedAnswering.delete(leaf);
      const error = stoppedTwice ? stalledTwice(caught) : caught;
      const silentTwice = silent && call?.silent.has(leaf) === true;
      if (silent) call?.silent.add(leaf);
      else call?.silent.delete(leaf);
      const limit = resendsLeft.getStore();
      const spent =
        (call !== undefined && (silentTwice || stoppedTwice || call.sends > call.most)) ||
        (limit !== undefined && limit.left <= 0);
      if (limit !== undefined) limit.left -= 1;
      const partial = begun || (silent ? !arrived : arrived || call?.wasCut === true);
      const canAsk = call !== undefined && (call.script || !text || !call.printed());
      if (canAsk && partial && !whole && !spent && isTransientChatError(error)) {
        call.cut = { error, silent };
        if (!silent) call.wasCut = true;
      }
      // The retry around a route of the gateway asks once more after a silence, also when a part had come, and rules itself
      // when that one goes silent too.
      const asksAgain =
        stalled && !spent && call === undefined && leaf.route?.providerId === "gateway";
      const final = (begun && !asksAgain) || spent;
      throw final ? markModelTransportFinal(error, (call?.sends ?? 1) > 1) : error;
    }
  };
}

/** The error of two requests that went silent, in the words of the retry wrapper, which every layer above takes as final. */
function stalledTwice(error: unknown): unknown {
  let entry = error;
  for (let depth = 0; depth < 8 && entry instanceof Error; depth += 1) {
    if (isModelStreamStalledError(entry)) {
      const { phase, afterMs, providerId } = entry;
      return new ModelStreamStalledError({
        phase,
        afterMs,
        ...(providerId === undefined ? {} : { providerId }),
        attempts: 2,
      });
    }
    entry = entry.cause;
  }
  return error;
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
 * sends the call once more, up to `most` times with every other reason to do so, and withdraws the part that came. A
 * line chat at a terminal does so only while no text of the answer was printed.
 * `provider` must be a wrapper the chat owns, because its methods are replaced.
 */
function resendCutAnswers(
  provider: ModelProvider,
  { most, given, script }: Pick<LineCall, "most" | "given" | "script">,
  printed: TurnResends["printed"] | undefined,
  options: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume">,
): ModelProvider {
  const { generate, stream } = provider;
  const open = (request: ModelRequest): LineCall => ({
    most,
    given,
    script,
    printed: () => printed?.(request) ?? true,
    signal: request.signal,
    sent: new Map(),
    sends: 0,
    silent: new Set(),
    stalled: new Set(),
    stoppedAnswering: new Set(),
    uncounted: 0,
    cut: undefined,
    wasCut: false,
  });
  provider.generate = (request) =>
    lineCall.run(open(request), () => generate.call(provider, request));
  if (stream === undefined) return provider;
  provider.stream = async function* (request) {
    const call = open(request);
    for (;;) {
      try {
        yield* readWithin(
          (step) => lineCall.run(call, step),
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
        const { error: cause, silent } = call.cut;
        const retry = Math.max(1, call.sends);
        const asked = askedWaitMs(cause);
        if (asked > MAX_ASKED_WAIT_MS) throw error;
        const delayMs = Math.max(retryDelayMs(Math.max(1, call.sends + call.uncounted)), asked);
        // A silence is told as the wrapper tells its own: the event with its status line comes before the wait.
        if (silent) yield silenceWithdrawn(provider, cause);
        else options.onRetry?.({ attempt: retry, delayMs, error: cause, request });
        await (options.sleep?.(delayMs) ?? pause(delayMs, request.signal));
        if (request.signal?.aborted) throw error;
        call.wasCut = false;
        if (silent) continue;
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

/** The longest wait a vendor may ask for that is waited out, as in the retry wrapper. */
const MAX_ASKED_WAIT_MS = 60_000;
/** The wait the vendor asked for when it refused a request (`Retry-After`), or 0. */
function askedWaitMs(error: unknown): number {
  let asked = 0;
  let entry = error;
  for (let depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth += 1) {
    const { retryAfterMs, cause } = entry as { retryAfterMs?: unknown; cause?: unknown };
    if (typeof retryAfterMs === "number" && retryAfterMs > asked) asked = retryAfterMs;
    entry = cause;
  }
  return asked;
}

/** The event of a silent request that is sent again, as the retry wrapper gives it. */
function silenceWithdrawn(provider: ModelProvider, error: unknown): ModelStreamEvent {
  const { phase, afterMs, providerId } = isModelStreamStalledError(error)
    ? error
    : { phase: undefined, afterMs: undefined, providerId: undefined };
  return {
    kind: "model.stream.retracted",
    metadata: {
      reason: modelStreamStalledEnvelopeOf(error)?.cause ?? "",
      status: MODEL_STREAM_STALL_RETRY_STATUS,
      code: MODEL_STREAM_STALLED_ERROR_CODE,
      providerId: providerId ?? provider.id,
      ...(phase === undefined ? {} : { phase, afterMs }),
      retry: 1,
      maxRetries: 1,
    },
  };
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
 * An answer that broke off part-way is sent again too, inside the same count: with `script` always, else while none of
 * its text was printed. The gateway and the built-in Bedrock are the exceptions: they may already have charged for the
 * part, so they are not asked again.
 */
export function withLineModelRetry(
  provider: ModelProvider,
  maxRetries: number | undefined,
  {
    script = false,
    printed,
    ...options
  }: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume"> & {
    readonly script?: boolean;
    readonly printed?: TurnResends["printed"];
  },
): ModelProvider {
  if (maxRetries === undefined && isRetryingModelProvider(provider)) return provider;
  // `bedrock:` as in isBuiltInBedrockProvider (bedrock-backend.ts), which would load the whole route here.
  const resendsCut =
    provider.route?.providerId !== "gateway" && !provider.id.startsWith("bedrock:");
  const most = maxRetries ?? DEFAULT_CHAT_MAX_RETRIES;
  const retrying = createRetryingModelProvider(
    provider,
    chatModelRetryOptions({
      ...(resendsCut ? countedInCall(options) : options),
      jitter: "none",
      random: () => 1 - Number.EPSILON,
      ...(maxRetries === undefined ? { maxRetries: most } : namedModelRetries(most)),
    }),
  );
  return resendsCut
    ? resendCutAnswers(
        retrying,
        { most, given: maxRetries !== undefined, script },
        printed,
        options,
      )
    : retrying;
}

/** The wrapper counts from 1 again after a cut answer. What it reports and how long it waits follow the whole call. */
function countedInCall(
  options: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume">,
): Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume"> {
  const sends = (attempt: number): number => Math.max(attempt, lineCall.getStore()?.sends ?? 0);
  return {
    sleep: (ms) => {
      const wait = Math.max(ms, retryDelayMs(sends(1) + (lineCall.getStore()?.uncounted ?? 0)));
      return options.sleep?.(wait) ?? pause(wait, lineCall.getStore()?.signal);
    },
    // `delayMs` as `sleep` above really waits.
    onRetry: (info) =>
      options.onRetry?.({
        ...info,
        attempt: sends(info.attempt),
        delayMs: Math.max(info.delayMs, retryDelayMs(sends(1))),
      }),
    onRetryResume: (info) => options.onRetryResume?.({ ...info, attempt: sends(info.attempt) }),
  };
}

/** Told when a request of the current turn waits to be sent again, and when that wait is over. */
export interface TurnResendListener {
  /** `retry` counts from 1 for each request; `delayMs` is how long it waits. */
  waiting(retry: number, error: unknown, delayMs: number): void;
  resumed(retry: number): void;
  /** Whether text of the request's answer is on the screen. */
  printed(): boolean;
}
export interface TurnResends extends Pick<ModelRetryOptions, "onRetry" | "onRetryResume"> {
  /** Whether a person already sees text of the answer to `request`. */
  printed(request: ModelRequest): boolean;
  /** Listens until the returned function is called. One turn listens at a time. */
  listen(listener: TurnResendListener): () => void;
}
/** Passes the wrapper's retries on to the turn that is running; `ofTurn` tells its requests from a helper agent's. */
export function createTurnResends(ofTurn: (request: ModelRequest) => boolean): TurnResends {
  let current: TurnResendListener | undefined;
  return {
    onRetry: ({ attempt, delayMs, error, request }) => {
      if (ofTurn(request)) current?.waiting(attempt, error, delayMs);
    },
    onRetryResume: ({ attempt, request }) => {
      if (ofTurn(request)) current?.resumed(attempt);
    },
    // A helper agent's answer is never printed as it comes.
    printed: (request) => ofTurn(request) && (current?.printed() ?? true),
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
