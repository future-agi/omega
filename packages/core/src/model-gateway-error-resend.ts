/**
 * The gateway-status resend allowances (`ModelRetryOptions.resendGatewayErrorStatus`): one per call, one per run.
 *
 * A call answered with 502, 503 or 504 may be sent again, up to {@link GATEWAY_ERROR_RESENDS_PER_CALL} times per call
 * (and not past the wrapper's `maxRetries`). A run holds a second count across all of its calls
 * (`ModelRetryOptions.resendGatewayErrorRunBudget`), apart from the stream-cut resend count: the runtime runs each model
 * call of a run inside that run's count ({@link withGatewayErrorResendRun}, and `withStreamCutResendRun` for streams),
 * keyed on the run's invocation context object, so the count goes with that object when the run is gone. A call made
 * outside a run has only the per-call limit.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** @internal The most gateway-status resends one call may send. */
export const GATEWAY_ERROR_RESENDS_PER_CALL = 3;

/** @internal The default of `ModelRetryOptions.resendGatewayErrorRunBudget`: gateway-status resends one run may send. */
export const DEFAULT_GATEWAY_ERROR_RESEND_RUN_BUDGET = 10;

/** The statuses the gateway-status resend grant may send again. */
export type ModelGatewayErrorStatus = 502 | 503 | 504;

/** @internal The gateway-status resend count of one run, across every call of the run. */
export interface GatewayErrorResendRun {
  /** Gateway-status resends sent in this run. */
  resends: number;
  /** True once the run's budget event was emitted: a run names its spent budget once. */
  budgetReported: boolean;
}

const runs = new AsyncLocalStorage<GatewayErrorResendRun>();
const runCounts = new WeakMap<object, GatewayErrorResendRun>();

/** @internal The gateway-status resend count of the run the current model call belongs to, if any. */
export function gatewayErrorResendRun(): GatewayErrorResendRun | undefined {
  return runs.getStore();
}

/** @internal The count of `run` (the run's invocation context object), created on its first call. */
export function gatewayErrorResendRunCount(run: object): GatewayErrorResendRun {
  let count = runCounts.get(run);
  if (count === undefined) runCounts.set(run, count = { resends: 0, budgetReported: false });
  return count;
}

/** @internal Runs `work` inside a run's gateway-status resend count (see {@link gatewayErrorResendRunCount}). */
export function inGatewayErrorResendRun<R>(count: GatewayErrorResendRun, work: () => R): R {
  return runs.run(count, work);
}

/**
 * @internal Runs one model call of `run` (the run's invocation context object), such as a `generate`, inside that run's
 * gateway-status resend count. Every call made with the same object shares one count; a child run has its own object
 * and its own count. The count is held only through that object: it is released with the run.
 */
export function withGatewayErrorResendRun<R>(run: object, work: () => R): R {
  return runs.run(gatewayErrorResendRunCount(run), work);
}

/** Errors built for an HTTP answer whose body failed while it was read (model-provider-http-error.ts). */
const answerBodyCut = new WeakSet<object>();

/** @internal Marks `error` as built for an answer whose body failed while it was read. */
export function markModelHttpAnswerBodyCut(error: object): void {
  answerBodyCut.add(error);
}

/**
 * @internal True when `error` was built for an HTTP answer whose body failed while it was read (a reset mid-body): the
 * answer was not received whole, and the gateway-status resend grant does not send the call again.
 */
export function isModelHttpAnswerBodyCut(error: unknown): boolean {
  return error !== null && typeof error === "object" && answerBodyCut.has(error);
}

/**
 * @internal One resend on the generate path, as a run traces it (`model.generate.resent`): the HTTP status the previous
 * attempt was answered with, or the cause of its failure, the attempt about to be sent, the wait before it and what
 * is left of the allowances. It carries no request or response body.
 */
export interface GenerateResendTraceEvent {
  readonly [key: string]: string | number;
  readonly providerId: string;
  readonly attempt: number;
  readonly wait_ms: number;
}

const generateResendSinks = new AsyncLocalStorage<(event: GenerateResendTraceEvent) => unknown>();

/**
 * @internal Runs one model call of a run, such as a `generate`, with `sink` receiving each resend a retry wrapper makes
 * on its generate path. The stream path records its resends as `model.stream.retracted` events instead.
 */
export function withGenerateResendTrace<R>(sink: (event: GenerateResendTraceEvent) => unknown, work: () => R): R {
  return generateResendSinks.run(sink, work);
}

/** @internal Hands a generate-path resend to the run's sink, if the call runs inside one; a failing sink does not end the call. */
export function reportGenerateResend(event: () => GenerateResendTraceEvent): Promise<void> | undefined {
  const sink = generateResendSinks.getStore();
  if (sink === undefined) return undefined;
  return (async () => {
    try {
      await sink(event());
    } catch {
      // The trace is a record of the call, not a part of it.
    }
  })();
}

/** Key of the count a person named in the options of a retry wrapper. A symbol, so it goes along when options are copied. */
const NAMED_RETRIES = Symbol("omega.model-retry.named-retries");

/**
 * @internal `maxRetries` for {@link ModelRetryOptions}, as a number a person named: a flag or a saved setting. It then
 * holds for a call answered with 502, 503 or 504 too: the per-call cap ({@link GATEWAY_ERROR_RESENDS_PER_CALL}) does not
 * stop it, and a run's default budget is never below it. A wrapper around the wrapper keeps it, within its own `maxRetries`.
 */
export function namedModelRetries(maxRetries: number): { readonly maxRetries: number } {
  const options = { maxRetries, [NAMED_RETRIES]: maxRetries };
  return options;
}

/** @internal The count {@link namedModelRetries} put into `options`, if it is a usable one. */
export function namedModelRetriesOf(options: object): number | undefined {
  const named = (options as { readonly [NAMED_RETRIES]?: unknown })[NAMED_RETRIES];
  return typeof named === "number" && Number.isInteger(named) && named >= 0 ? named : undefined;
}

/** @internal `options` with the count an inner retry wrapper was given by a person, unless they carry their own. */
export function withInheritedNamedRetries<T extends object>(options: T, inherited: number | undefined): T {
  return inherited === undefined || namedModelRetriesOf(options) !== undefined ? options : { ...options, [NAMED_RETRIES]: inherited };
}
