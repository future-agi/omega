/** What a chat sends again when a model call fails. One place, for every provider and every way to chat. */
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createRetryingModelProvider,
  isModelStreamInterruptedError,
  isModelStreamStalledError,
  isRetryingModelProvider,
  MODEL_STREAM_STALL_RETRY_STATUS,
  MODEL_STREAM_STALLED_ERROR_CODE,
  markModelTransportFinal,
  ModelStreamStalledError,
  modelStreamStalledEnvelopeOf,
  modelErrorHttpStatus,
  modelProviderDefaults,
  namedModelRetries,
  type ModelProvider,
  type ModelRequest,
  type ModelRetryOptions,
  type ModelStreamEvent,
  withRefusedRetry,
  withModelMaxRetryAfterFromEnv
} from "@omega/core";
import { askedWaitMs } from "./asked-wait.js";
import { tellAgentOfResume, tellAgentOfWait } from "./lane-waits.js";
import { hearInnerWaits, sayProviderPause } from "./inner-waits.js";
import { providerCredential } from "../connect/provider-credential.js";
import { noteHeldRequests } from "./held-request.js";
import { readWithin } from "./model-call-account.js";
import {
  DEFAULT_CHAT_MAX_RETRIES,
  exceptUsedUpPlan,
  isTransientChatError,
  RATE_LIMIT_BACKOFF,
  retryDelayMs,
} from "./retry-policy.js";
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
  /** Whether an answer that ended with nothing in it uses up none of those, see {@link EMPTY_ANSWER_RESENDS}. */
  readonly longer: boolean;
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
  /** The provider that was asked last. */
  asked: ModelProvider | undefined;
  /** Whether the call has waited for a rate limit. The retry wrapper alone then decides about a refusal that brought nothing. */
  paused: boolean;
  /** Requests that went silent after some text and are not in `sends`. The waits count them. */
  uncounted: number;
  /**
   * Set when that provider's answer broke off part-way and the call may still be sent again. `silent` is for a request
   * that brought nothing at all.
   */
  cut:
    | {
        readonly error: unknown;
        readonly silent: boolean;
        /** Nothing came, so there is nothing to withdraw. */
        readonly empty: boolean;
        /** It comes after the usual tries, see {@link EMPTY_ANSWER_RESENDS}. */
        readonly late: boolean;
      }
    | undefined;
  /** For each provider: its requests, and how many of its answers ended by themselves with nothing in them. */
  readonly tallies: Map<ModelProvider, { tries: number; empties: number }>;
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

/**
 * How often a call is sent again at the most, without a number from the user, when answers end by themselves with
 * nothing in them. Such an answer uses up none of the usual tries: a proxy that shows a page of its own while the server
 * behind it starts answers like that, for longer than the 3.5 s of those.
 */
export const EMPTY_ANSWER_RESENDS = 15;
/** The wait before the fourth and each later resend of such a call: 2 to 4.75 s, so that all are spread over 44 s. */
const emptyAnswerWaitMs = (retry: number): number => 1000 + 250 * retry;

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
 * Outside the count is also an answer that ended with nothing in it, up to {@link EMPTY_ANSWER_RESENDS} resends.
 * `leaf` must be a wrapper the chat owns, because its `stream` is replaced.
 */
export function sendOnceAfterText(leaf: ModelProvider): void {
  const stream = leaf.stream;
  if (stream === undefined) return;
  leaf.stream = async function* (request) {
    const call = lineCall.getStore();
    const tally = call?.tallies.get(leaf) ?? { tries: 0, empties: 0 };
    if (call !== undefined) {
      call.tallies.set(leaf, tally);
      tally.tries += 1;
      call.sends = (call.sent.get(leaf) ?? 0) + 1;
      call.sent.set(leaf, call.sends);
      call.asked = leaf;
      call.cut = undefined;
    }
    let text = false;
    let begun = false;
    let arrived = false;
    let whole = false;
    let empty = true;
    try {
      for await (const event of stream.call(leaf, request)) {
        if (event.kind === "model.stream.completed") whole = true;
        if (event.kind !== "model.stream.started") arrived = true;
        if (!bringsNothing(event)) empty = false;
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
      if (call?.longer === true && empty && isEndWithoutCut(error)) tally.empties += 1;
      const spent =
        (call !== undefined &&
          (silentTwice ||
            stoppedTwice ||
            call.sends - tally.empties > call.most ||
            (tally.empties > 0 && tally.tries > EMPTY_ANSWER_RESENDS))) ||
        (limit !== undefined && limit.left <= 0);
      if (limit !== undefined) limit.left -= 1;
      // The retry wrapper has used its tries up: what is left is sent by resendCutAnswers.
      const late = call !== undefined && tally.empties > 0 && call.sends > call.most;
      const partial = begun || (silent ? !arrived : arrived || call?.wasCut === true);
      const canAsk =
        call !== undefined &&
        !(call.paused && empty && !stalled) &&
        (call.script || !text || !call.printed());
      if (canAsk && partial && !whole && !spent && isTransientChatError(error)) {
        call.cut = { error, silent, empty: late && empty, late };
        if (!silent) call.wasCut = true;
      } else if (late && empty && !silent && !spent && isTransientChatError(error))
        call.cut = { error, silent, empty, late };
      throw begun || spent || late ? markModelTransportFinal(error, (call?.sends ?? 1) > 1) : error;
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

/** The events with which a stream opens, before any of the answer. */
const OPENING_EVENTS: ReadonlySet<unknown> = new Set([
  "message_start",
  "ping",
  "response.created",
  "response.queued",
  "response.in_progress",
]);

/** True for an event of a stream that says nothing of the answer, such as a frame that only names the role. */
function bringsNothing(event: ModelStreamEvent): boolean {
  if (event.kind === "model.stream.started") return true;
  if (event.kind === "model.stream.delta") return contentToText(event.content).length === 0;
  if (event.kind !== "model.stream.raw") return false;
  const { type, choices, content_block } = (event.raw ?? {}) as Record<string, unknown>;
  if (OPENING_EVENTS.has(type)) return true;
  if (type === "content_block_start") {
    const block = content_block as { type?: unknown; text?: unknown } | undefined;
    return block?.type === "text" && !block.text;
  }
  return (
    Array.isArray(choices) &&
    choices.every((choice: { delta?: object } | null) =>
      Object.entries(choice?.delta ?? {}).every(
        ([name, value]) => name === "role" || value === null || value === "",
      ),
    )
  );
}

/** True when the server ended the stream itself, and the connection did not break. */
const isEndWithoutCut = (error: unknown): boolean =>
  isModelStreamInterruptedError(error) &&
  (error as { transportCut?: unknown }).transportCut !== true;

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
  { most, given, longer, script }: Pick<LineCall, "most" | "given" | "longer" | "script">,
  printed: TurnResends["printed"] | undefined,
  options: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume">,
): ModelProvider {
  const { generate, stream } = provider;
  const open = (request: ModelRequest): LineCall => ({
    most,
    given,
    longer,
    script,
    printed: () => printed?.(request) ?? true,
    signal: request.signal,
    sent: new Map(),
    sends: 0,
    silent: new Set(),
    stalled: new Set(),
    stoppedAnswering: new Set(),
    asked: undefined,
    paused: false,
    uncounted: 0,
    cut: undefined,
    tallies: new Map(),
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
        const { error: cause, silent, empty, late } = call.cut;
        const retry = Math.max(1, call.sends);
        const asked = askedWaitMs(cause);
        if (asked > MAX_ASKED_WAIT_MS) throw error;
        const delayMs = Math.max(
          late ? emptyAnswerWaitMs(retry) : retryDelayMs(Math.max(1, call.sends + call.uncounted)),
          asked,
        );
        // A silence is told as the wrapper tells its own: the event with its status line comes before the wait.
        if (silent) yield silenceWithdrawn(provider, cause);
        else options.onRetry?.({ attempt: retry, delayMs, error: cause, request });
        await (options.sleep?.(delayMs) ?? pause(delayMs, request.signal));
        if (request.signal?.aborted) throw error;
        call.wasCut = false;
        if (silent) continue;
        options.onRetryResume?.({ attempt: retry, request });
        if (empty) continue;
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
 * What the retry around a chat's provider sends again, in full screen, line mode and `--json`, on every provider: a
 * refused request, a 5xx, a dropped connection, a timeout, and an answer that ended before any of it arrived. The
 * wrapper asks this only while nothing of the answer was shown.
 * An account whose plan is used up is asked once.
 *
 * `waits` says who chooses the waits: `"fixed"` is the caller, for every failure. Otherwise it is the provider the retry
 * goes around, and a closed connection gets the long waits, see {@link isSentAgainByChat}.
 */
export function chatModelRetryOptions(
  options: ModelRetryOptions,
  waits: "fixed" | ModelProvider,
): ModelRetryOptions {
  return exceptUsedUpPlan(withRefusedRetry({
    ...withModelMaxRetryAfterFromEnv(options, process.env),
    resendStreamCutBeforeOutput: true,
    resendGatewayErrorStatus: true,
    // `--max-retries` is the count here too; the wrapper's own limit for a lost connection is 3.
    connectionBackoff: { maxResends: Math.max(1, options.maxRetries ?? DEFAULT_CHAT_MAX_RETRIES) },
    isAdditionalReplaySafe:
      waits === "fixed"
        ? isTransientChatError
        : (error) => isSentAgainByChat(error, !runsVendorTools(waits)),
  }));
}

/**
 * `provider` with the retry of a line mode or `--json` chat around it: `--max-retries` is the most one request is sent
 * again. The wrapper counts, and an error it lets through is final to the runtime's own retry and to the turn loop, so
 * no second count runs on top. That is also why it is there with 0: the one request that failed is the last.
 *
 * The waits are the whole 0.5, 1 and 2 s, never a random part: that can be over in a moment, and a script would lose its
 * answer to an outage of a second. (`random` is for a 502, 503, 504 or an early end, which wait a random part whatever
 * `jitter` says.) Only the waits for a rate limit are random here too: scripts that were refused together must not come
 * back together. They are none of the tries that are counted, see {@link RATE_LIMIT_BACKOFF}.
 *
 * A provider that brings its own retry (the gateway) keeps its count until the user gives one.
 *
 * Without a number, an answer that ended by itself with nothing in it uses up none of these tries, see
 * {@link EMPTY_ANSWER_RESENDS}.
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
    rateLimits = false,
    printed,
    resentInside,
    ...options
  }: Pick<ModelRetryOptions, "sleep" | "onRetry" | "onRetryResume"> & {
    readonly script?: boolean;
    /** Whether a rate limit is waited out, see {@link RATE_LIMIT_BACKOFF}: the retry is on and the user gave no number. */
    readonly rateLimits?: boolean;
    readonly printed?: TurnResends["printed"];
    readonly resentInside?: TurnResends["resentInside"];
  },
): ModelProvider {
  // It keeps its count and its silence on stdout; a pause for a rate limit is told on stderr, in every line chat.
  if (maxRetries === undefined && isRetryingModelProvider(provider)) {
    const say = tellingAgent(sayProviderPause());
    return hearInnerWaits(provider, {
      onRetry: (info) => {
        resentInside?.(info.request);
        say(info);
      },
      onRetryResume: tellAgentOfResume,
    });
  }
  // `bedrock:` as in isBuiltInBedrockProvider (bedrock-backend.ts), which would load the whole route here.
  const resendsCut =
    provider.route?.providerId !== "gateway" && !provider.id.startsWith("bedrock:");
  const most = maxRetries ?? DEFAULT_CHAT_MAX_RETRIES;
  const retrying = createRetryingModelProvider(
    provider,
    chatModelRetryOptions(
      {
        ...(resendsCut ? countedInCall(options) : options),
        jitter: "none",
        random: () => 1 - Number.EPSILON,
        rateLimitBackoff: rateLimits ? { ...RATE_LIMIT_BACKOFF, random: Math.random } : { totalMs: 0 },
        ...(maxRetries === undefined ? { maxRetries: most } : namedModelRetries(most)),
      },
      "fixed",
    ),
  );
  const asking = resendsCut
    ? resendCutAnswers(
        retrying,
        {
          most,
          given: maxRetries !== undefined,
          longer: maxRetries === undefined,
          script,
        },
        printed,
        options,
      )
    : retrying;
  return script
    ? asking
    : noteHeldRequests(
        asking,
        () => true,
        () => providerCredential(provider)?.vendor ?? provider.route?.providerId ?? provider.id,
      );
}

/** `onRetry`, and the background agent whose call it is hears of the wait too. */
const tellingAgent =
  (onRetry: NonNullable<ModelRetryOptions["onRetry"]>): typeof onRetry =>
  (info) => {
    tellAgentOfWait(info.error, info.delayMs);
    onRetry(info);
  };

/** A request that a rate limit refused is none of the tries of its call. */
function takeBack(call: LineCall | undefined): void {
  const tally = call?.asked === undefined ? undefined : call.tallies.get(call.asked);
  if (call?.asked === undefined || tally === undefined) return;
  call.paused = true;
  call.sent.set(call.asked, (call.sends -= 1));
  tally.tries -= 1;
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
    onRetry: (info) => {
      if (info.rateLimitPause === true) takeBack(lineCall.getStore());
      options.onRetry?.({ ...info, attempt: sends(info.attempt) });
    },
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
  /** Told when a provider with a retry of its own sends the request again. */
  resentInside?(): void;
}
export interface TurnResends extends Pick<ModelRetryOptions, "onRetry" | "onRetryResume"> {
  /** Whether a person already sees text of the answer to `request`. */
  printed(request: ModelRequest): boolean;
  /** The provider's own retry sends `request` again. */
  resentInside(request: ModelRequest): void;
  /** Listens until the returned function is called. One turn listens at a time. */
  listen(listener: TurnResendListener): () => void;
}
/** Passes the wrapper's retries on to the turn that is running; `ofTurn` tells its requests from a helper agent's. */
export function createTurnResends(ofTurn: (request: ModelRequest) => boolean): TurnResends {
  let current: TurnResendListener | undefined;
  return {
    onRetry: ({ attempt, error, request, delayMs }) => {
      tellAgentOfWait(error, delayMs);
      if (ofTurn(request)) current?.waiting(attempt, error, delayMs);
    },
    onRetryResume: ({ attempt, request }) => {
      tellAgentOfResume();
      if (ofTurn(request)) current?.resumed(attempt);
    },
    // A helper agent's answer is never printed as it comes.
    printed: (request) => ofTurn(request) && (current?.printed() ?? true),
    resentInside: (request) => {
      if (ofTurn(request)) current?.resentInside?.();
    },
    listen(listener) {
      current = listener;
      return () => {
        if (current === listener) current = undefined;
      };
    },
  };
}

const CLOSED_CONNECTION_CODES: ReadonlySet<unknown> = new Set([
  "ECONNRESET",
  "EPIPE",
  "ERR_SOCKET_CLOSED",
  "UND_ERR_SOCKET",
]);
/**
 * The failures a chat has sent again on top of those the retry wrapper sends again by itself. A connection the server
 * closed is one of the wrapper's own: it spreads those tries over 6 to 9 s, so that they outlast a server that restarts,
 * but only for an error this does not claim. A claimed one waits a random part of 0.5, 1 and 2 s.
 *
 * `headersToo`: also when the headers had come, but nothing of an answer. The wrapper does not send that one again for a
 * request with the vendor's own tools, so there the chat claims it.
 */
export function isSentAgainByChat(error: unknown, headersToo = false): boolean {
  return isTransientChatError(error) && !isClosedByServer(error, headersToo);
}
/**
 * True when the server closed or reset the connection before any of its answer. Not a refused connection: in the
 * hardened process `omega` runs in, the wrapper does not recognize one and would not send it again. For the same reason
 * not a timeout, an HTTP status, or a stream that broke off after its first event, except on Chat Completions: there the
 * first event only names the role.
 */
function isClosedByServer(error: unknown, headersToo: boolean): boolean {
  if (modelErrorHttpStatus(error) !== undefined) return false;
  let closed = false;
  let entry = error;
  for (let depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth += 1) {
    const { name, code, message, api, cause } = entry as Record<string, unknown>;
    if (name === "AbortError" || name === "TimeoutError") return false;
    if (isModelStreamInterruptedError(entry) && !(headersToo && api === "chat.completions"))
      return false;
    // undici's word for a body that broke off: the headers had come.
    if (message === "terminated" && !headersToo) return false;
    if (CLOSED_CONNECTION_CODES.has(code)) closed = true;
    entry = cause;
  }
  return closed;
}
/** True when `provider` puts tools the vendor runs itself, such as Anthropic's web search, into a chat's requests. */
function runsVendorTools(provider: ModelProvider): boolean {
  const agent = { id: "chat", name: "Chat", instructions: "Answer.", model: provider.id };
  return (modelProviderDefaults(provider, agent)?.serverTools.length ?? 0) > 0;
}
