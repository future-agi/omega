/**
 * model-call-deadline.ts — the two deadlines of one model call, shared by every HTTP model provider.
 *
 * - `timeoutMs`, the idle limit: the call fails when the vendor has sent nothing for that long while the provider
 *   waits on it — no response headers yet, or no new part of the body. An answer that keeps arriving is never cut by
 *   it, however long it takes, and a caller that is slow to read is not counted as the vendor's silence. A value of
 *   0 or less turns it off. Any byte counts, so a server that sends keep-alive bytes (an SSE `ping`) holds the call
 *   open: bound that with `totalTimeoutMs`.
 * - `totalTimeoutMs`, the wall clock: the call fails once it has run that long, answer still arriving or not. No default; when the option is absent,
 *   `OMEGA_MODEL_TOTAL_TIMEOUT_MS` in the environment sets it. The default of Omega's own clients counts from the last word (model-answer-line.ts).
 *
 * Both fail the call with a `TimeoutError` (a `DOMException`, as `AbortSignal.timeout` gives) whose message starts as
 * that one's does ("The operation was aborted due to timeout"), then names the option, its value and how to raise it (the idle one also names a set `totalTimeoutMs`). The error reaches the request through its abort signal and the body through the wrapper
 * below, so it ends the call even on a `fetch` that ignores the signal. They bound the provider's own wait; the
 * transport underneath (`globalModelFetch`, `createModelHttpFetch`: 15 minutes of silence) has its own limit, and a
 * `fetch` passed without Omega's dispatcher (`withModelDispatcher`) keeps the dispatcher's own (300 s on Node's default `Agent`).
 *
 * Response wrappers retain one-key evidence already captured by the transport; they never parse it anew.
 */
import { carryOneKeyGatewayEvidence, createOneKeyGatewayReplayScope, oneKeyGatewayEvidenceOf, withOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { OneKeyGatewayOutcomeUnknownError } from "./one-key-gateway-outcome.js";
import { ModelStreamStalledError, resolveModelStreamStallLimits, resolveModelTotalTimeoutMs, silenceBeforeAnswer, type ModelStreamStallOptions } from "./model-stream-stall.js";

/**
 * The deadline options every HTTP model provider takes. `firstByteTimeoutMs` and `streamIdleTimeoutMs` (the
 * stream-idle guard, model-stream-stall.ts) apply to streaming calls only.
 */
export interface ModelCallDeadlineOptions extends ModelStreamStallOptions {
  /**
   * The idle limit, in milliseconds: the call fails when it has received nothing (no response headers, no new part
   * of the body) for this long. A value of 0 or less turns it off.
   */
  readonly timeoutMs?: number;
  /**
   * The wall-clock limit, in milliseconds, for the whole call, response body included: the call fails once it has
   * run this long. When absent, or 0 or less, there is none.
   */
  readonly totalTimeoutMs?: number;
}

/** The `fetch` and signal for one model call, both bound to its deadlines. */
export interface ModelCall {
  /** Sends each request of the call; the idle limit runs while it waits for headers and for each body chunk. */
  readonly fetch: typeof fetch;
  /** The caller's signal joined with the deadlines; pass it to the request and to the body reader. */
  readonly signal: AbortSignal | undefined;
  /** Parser-confirmed progress only: transport keep-alives are not reasoning. */
  readonly progress?: (kind: "reasoning" | "output") => void;
}

const MAX_TIMER_MS = 2_147_483_647;

function limit(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, MAX_TIMER_MS) : undefined;
}

/**
 * `{ timeoutMs, totalTimeoutMs, firstByteTimeoutMs, streamIdleTimeoutMs }` as given, with absent fields left out (for
 * spreading into a provider's options).
 */
export function modelCallDeadlineOptions(options: ModelCallDeadlineOptions): ModelCallDeadlineOptions {
  return {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: options.firstByteTimeoutMs } : {}),
    ...(options.streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs } : {})
  };
}

/** Marks a call as streaming, so the stream-idle guard (`firstByteTimeoutMs`, `streamIdleTimeoutMs`) applies to it. */
export interface ModelCallStreamOptions {
  /** The provider whose stream this is, named in a stall error. */
  readonly providerId?: string;
  /** A native or explicitly configured local/self-hosted endpoint gets the longer route defaults. */
  readonly local?: boolean;
  /** When true, apply `firstByteTimeoutMs` only (for non-streaming HTTP requests waiting on initial response bytes). */
  readonly firstByteOnly?: boolean;
  readonly thinkingGraceMs?: number;
}

/**
 * Binds one model call to its deadlines. `defaultTimeoutMs` is the idle limit when `options.timeoutMs` is absent
 * (300,000 ms for the built-in providers; none for `vertex:`). With neither limit, `fetchImpl` and `callerSignal`
 * come back unchanged, except that inside a retry attempt the fetch only records retry evidence (see the end of this file).
 *
 * `stream`, given by a provider's streaming path, adds the stream-idle guard: a request whose answer body sends no
 * byte within `firstByteTimeoutMs`, or nothing for `streamIdleTimeoutMs` while a read waits on it, fails the call
 * with a {@link ModelStreamStalledError}.
 */
export function modelCall(
  fetchImpl: typeof fetch,
  callerSignal: AbortSignal | undefined,
  options: ModelCallDeadlineOptions,
  defaultTimeoutMs?: number,
  stream?: ModelCallStreamOptions
): ModelCall {
  const idleMs = limit(options.timeoutMs ?? defaultTimeoutMs);
  const total = resolveModelTotalTimeoutMs(options.totalTimeoutMs), totalMs = limit(total); const line = stream !== undefined && stream.firstByteOnly !== true ? answerLine() : undefined; if (total !== undefined) noteOwnLimit(line);
  const resolvedStall = stream !== undefined ? resolveModelStreamStallLimits(options, stream) : { firstByteMs: undefined, idleMs: undefined };
  const stall = stream?.firstByteOnly === true ? { firstByteMs: resolvedStall.firstByteMs, idleMs: undefined } : resolvedStall; const before = silenceBeforeAnswer(options, stall, stream !== undefined && stream.firstByteOnly !== true);
  if (idleMs === undefined && totalMs === undefined && stall.firstByteMs === undefined && stall.idleMs === undefined) return { fetch: insideModelAttempt() ? trackedFetch(fetchImpl) : fetchImpl, signal: callerSignal };

  const controller = new AbortController();
  // With only the stream-idle guard on (`timeoutMs` 0 or absent with no default, no `totalTimeoutMs`), the request
  // keeps the caller's own signal and its body is read only when the consumer asks, as with no wrapper; a stall
  // cancels the vendor's body and fails the wrapper's.
  const stallOnly = idleMs === undefined && totalMs === undefined;
  const signal = stallOnly ? callerSignal : callerSignal !== undefined ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
  const vendorReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  const bodies = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let waiting = 0; let clock: AnswerClock | undefined; // the total limit, and what came of the answer until then

  const unref = (timer: ReturnType<typeof setTimeout>): void => {
    // A call nobody finishes reading must not keep the process alive.
    (timer as { unref?: () => void }).unref?.();
  };
  const clearIdle = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
  };
  const stallTimers = new Set<ReturnType<typeof setTimeout>>();
  const abortWith = (reason: unknown): void => {
    if (controller.signal.aborted) return;
    clearIdle();
    if (totalTimer !== undefined) clearTimeout(totalTimer);
    for (const timer of stallTimers) clearTimeout(timer);
    stallTimers.clear();
    controller.abort(reason);
    for (const reader of vendorReaders) void reader.cancel(reason).catch(() => undefined);
    vendorReaders.clear();
    for (const body of bodies) {
      try {
        body.error(reason);
      } catch {
        // already closed or errored
      }
    }
  };
  const fail = (message: string): void => abortWith(new DOMException(message, "TimeoutError"));
  /** Starts a stream-idle guard timer; the returned function stops it. `longer` is asked when `ms` are over: only then is it known whether the answer had begun. */
  const stallTimer = (phase: "first-byte" | "idle", ms: number, longer = (): number => ms): (() => void) => {
    let timer: ReturnType<typeof setTimeout>;
    const start = (wait: number, afterMs: number): void => {
      timer = setTimeout(() => {
        stallTimers.delete(timer);
        const next = longer();
        if (next === Number.POSITIVE_INFINITY) return;
        if (next > afterMs) start(next - afterMs, next);
        else abortWith(new ModelStreamStalledError({ phase, afterMs, ...(stream?.providerId !== undefined ? { providerId: stream.providerId } : {}) }));
      }, wait);
      unref(timer);
      stallTimers.add(timer);
    };
    start(ms, ms);
    return () => {
      clearTimeout(timer);
      stallTimers.delete(timer);
    };
  };
  /** Runs `work` (a wait on the vendor) under the idle limit; the limit restarts for each wait. */
  const waitOnVendor = async <T>(work: () => Promise<T>, isBefore: () => boolean): Promise<T> => {
    if (idleMs !== undefined && !controller.signal.aborted) {
      waiting += 1;
      clearIdle();
      const start = (wait: number, afterMs: number): void => {
        idleTimer = setTimeout(() => {
          if (isBefore()) {
            if (before.call === Number.POSITIVE_INFINITY) return;
            // Give the armed stream-stall guard a clear margin so the unset default idle limit never races
            // and fires a non-stall TimeoutError at the exact same millisecond.
            const target = stallTimers.size > 0 && before.call > 0 ? before.call + 1_000 : before.call;
            if (target > afterMs) {
              start(target - afterMs, target);
              return;
            }
          }
          fail(`The operation was aborted due to timeout: the model call received nothing for ${afterMs} ms (timeoutMs, the idle limit). To wait longer, pass a larger timeoutMs, or 0 to turn this limit off${totalMs !== undefined ? `; totalTimeoutMs, ${totalMs} ms, still bounds the whole call` : ""}.`);
        }, wait);
        unref(idleTimer);
      };
      start(idleMs, idleMs);
    }
    try {
      return await work();
    } finally {
      if (idleMs !== undefined && --waiting === 0) clearIdle();
    }
  };
  // Keep a physical one-key no-response outcome: selecting only TimeoutError would erase its replay veto.
  // Other transports retain their original deadline selection and evidence behavior.
  const deadlineReason = (error: unknown): unknown => error instanceof OneKeyGatewayOutcomeUnknownError ? error : (controller.signal.aborted
    ? withOneKeyGatewayEvidence(controller.signal.reason, oneKeyGatewayEvidenceOf(error))
    : error);

  // A hard wall remains hard unless the operator explicitly budgets extra time for active thinking.
  // Observe progress at the parser, not the socket: pings and partial frames only reset byte-idle timers.
  const grace = totalMs === undefined ? undefined : limit(stream?.thinkingGraceMs);
  let lastProgress: number | undefined;
  let started = false;
  const callFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (!started) {
      started = true;
      if (totalMs !== undefined) {
        if (grace === undefined) {
          const started = clock = startAnswerClock(totalMs, line); const look = (): void => { const left = started.left(); if (left > 0) unref(totalTimer = setTimeout(look, left)); else abortWith(started.ended()); };
          unref(totalTimer = setTimeout(look, totalMs));
        } else {
          const startedAt = performance.now();
          const activityMs = Math.min(totalMs, stall.idleMs ?? Infinity, idleMs ?? Infinity);
          let extended = false;
          const checkDeadline = (): void => {
            if (lastProgress !== undefined) {
              const now = performance.now();
              const remaining = Math.min(startedAt + totalMs + grace, lastProgress + activityMs) - now;
              if (remaining > 0) {
                extended = true;
                totalTimer = setTimeout(checkDeadline, Math.ceil(remaining));
                unref(totalTimer);
                return;
              }
              if (extended) {
                fail(`The operation was aborted due to timeout: reasoning progress stopped or the additional ${grace} ms reasoning allowance expired (totalTimeoutMs: ${totalMs} ms, thinkingGraceMs).`);
                return;
              }
            }
            fail(`The operation was aborted due to timeout: the model call ran for ${totalMs} ms (totalTimeoutMs, the wall-clock limit). To let it run longer, pass a larger totalTimeoutMs, or 0 to turn this limit off.`);
          };
          totalTimer = setTimeout(checkDeadline, totalMs);
          unref(totalTimer);
        }
      }
    }
    if (controller.signal.aborted) throw controller.signal.reason; const attemptRequest = trackModelAttemptRequest(init, input);
    // The stream-idle guard: the first byte of this request's answer body is due within firstByteMs.
    let stopFirstByte: (() => void) | undefined = stall.firstByteMs !== undefined ? stallTimer("first-byte", stall.firstByteMs) : undefined;
    /** Ends the first-byte wait of this request (a byte came, or the request is done with). */
    const firstByteSeen = (): void => {
      stopFirstByte?.();
      stopFirstByte = undefined;
    };
    // The stream idle limit starts after the first byte, also when the first-byte limit is off.
    let firstByteArrived = false;
    // A transport that sends again inside this request (Connect's Codex fetch) waits with no request out: the first-byte
    // limit stops for that wait and starts in full for the next send (pauseModelStreamFirstByte, model-stream-stall.ts).
    let sendDone = false;
    const pauseFirstByte = (): (() => void) => {
      if (stopFirstByte === undefined || stall.firstByteMs === undefined) return () => undefined;
      const firstByteMs = stall.firstByteMs;
      firstByteSeen();
      let resumed = false;
      return () => {
        if (resumed || sendDone || controller.signal.aborted || callerSignal?.aborted === true) return;
        resumed = true;
        stopFirstByte = stallTimer("first-byte", firstByteMs);
      };
    };
    let response: Response;
    try {
      response = await waitOnVendor(async () => {
        const gatewayReplay = createOneKeyGatewayReplayScope();
        let abortTimer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        const aborted = new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            // Let abort-aware transports finish their promise chain first, retaining their typed
            // no-response outcome. A stuck transport gets only this event-loop turn, not another wait.
            abortTimer = setTimeout(() => reject(gatewayReplay.failure(controller.signal.reason)), 0);
            unref(abortTimer);
          };
          controller.signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          return await Promise.race([
            gatewayReplay.run(async () => {
              const answer = await (stall.firstByteMs !== undefined ? withModelStreamFirstBytePause(pauseFirstByte, () => fetchImpl(input, init)) : fetchImpl(input, init));
              sendDone = true; attemptRequest.responded();
              if (controller.signal.aborted) {
                // This continuation still owns late headers after the race has rejected. Never
                // wait for a signal-insensitive body's cancellation before settling the deadline.
                void answer.body?.cancel().catch(() => undefined);
                throw withOneKeyGatewayEvidence(controller.signal.reason, oneKeyGatewayEvidenceOf(answer));
              }
              return answer;
            }),
            aborted
          ]);
        } finally {
          if (onAbort !== undefined) controller.signal.removeEventListener("abort", onAbort);
          if (abortTimer !== undefined) clearTimeout(abortTimer);
        }
      }, () => true);
    } catch (error) {
      sendDone = true;
      firstByteSeen();
      if (!controller.signal.aborted) attemptRequest.failed(error); throw deadlineReason(error);
    }
    if (controller.signal.aborted) {
      firstByteSeen();
      void response.body?.cancel().catch(() => undefined);
      throw withOneKeyGatewayEvidence(controller.signal.reason, oneKeyGatewayEvidenceOf(response));
    }
    // An error answer is not a stream, and its body may go unread (a 401 before a token refresh): no stall limit on it.
    if (response.body === null || !response.ok) {
      firstByteSeen();
      if (response.body === null) return response;
      firstByteArrived = true;
    }
    const reader = response.body.getReader();
    vendorReaders.add(reader);
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let ended = false;
    /** The vendor's body is done with: stop tracking it and give its lock back, as a plain read to the end would. */
    const end = (): void => {
      firstByteSeen();
      vendorReaders.delete(reader);
      if (ended) return;
      ended = true;
      if (bodyController !== undefined) bodies.delete(bodyController);
      try {
        reader.releaseLock();
      } catch {
        // a read is still pending; cancel() settles it
      }
    };
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        bodyController = streamController;
        bodies.add(streamController);
      },
      async pull(streamController) {
        let next: ReadableStreamReadResult<Uint8Array>;
        // After the first byte, each read waits on the vendor under the stream idle limit; a model that only thinks so far may take longer.
        const isBefore = (): boolean => !firstByteArrived || (line !== undefined && line.hasBegun !== true);
        const stopIdle = firstByteArrived && response.ok && stall.idleMs !== undefined && !controller.signal.aborted ? stallTimer("idle", stall.idleMs, () => (isBefore() ? before.stream : 0)) : undefined;
        try {
          next = await waitOnVendor(() => reader.read(), isBefore);
          if (!next.done && next.value.byteLength > 0) { if (response.ok) { noteLife(line); clock?.take(next.value); }
            firstByteArrived = true;
            firstByteSeen();
          }
        } catch (error) {
          end();
          try {
            streamController.error(deadlineReason(error));
          } catch {
            // the deadline already errored it, or the consumer cancelled it
          }
          return;
        } finally {
          stopIdle?.();
        }
        if (ended) return;
        if (next.done) {
          end();
          // The answer is whole: the wall clock has nothing left to bound.
          if (bodies.size === 0 && totalTimer !== undefined) clearTimeout(totalTimer);
          try {
            streamController.close();
          } catch {
            // the deadline errored it first
          }
          return;
        }
        try {
          streamController.enqueue(next.value);
        } catch {
          // the deadline errored it first
        }
      },
      async cancel(reason) {
        firstByteSeen();
        vendorReaders.delete(reader);
        if (bodyController !== undefined) bodies.delete(bodyController);
        await reader.cancel(reason).catch(() => undefined);
        end();
      }
    }, stallOnly ? { highWaterMark: 0 } : undefined);
    return carryOneKeyGatewayEvidence(response, new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }));
  }) as typeof fetch;

  return { fetch: callFetch, signal, ...(grace === undefined ? {} : {
    progress: (kind) => {
      // A regular text stream never borrows time. Keep a reply alive when it moves from thinking to answering.
      if (kind === "reasoning" || lastProgress !== undefined) lastProgress = performance.now();
    }
  }) };
}

// Retry evidence. Inside a retry attempt (model-retry.ts), `attemptRequest` records when the attempt's only request
// failed because its socket was closed or reset before any response arrived, such as a kept-alive socket the server
// closed while idle; the retry wrapper may then send the request again (model-no-send.ts). With neither limit set,
// `trackedFetch` records the same and changes nothing else: it is the public `trackModelFetch`. Imported last
// (imports are hoisted) so the line numbers above stay put.
import { insideModelAttempt, trackModelAttemptRequest, trackModelFetch } from "./model-no-send.js";
// What came of the answer until its time was over: a word, or only signs of life.
import { answerLine, noteLife, noteOwnLimit, startAnswerClock, type AnswerClock } from "./model-answer-line.js";
// The first-byte pause hook of a stream-guarded request (see callFetch above).
import { withModelStreamFirstBytePause } from "./model-stream-stall.js";

function trackedFetch(fetchImpl: typeof fetch): typeof fetch {
  return trackModelFetch(fetchImpl);
}
