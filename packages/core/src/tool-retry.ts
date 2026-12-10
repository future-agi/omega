import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { createOneKeyGatewayAttemptRecord, isOneKeyReplayForbidden, isOneKeyResendForbidden } from "./one-key-gateway-evidence.js";
import { ownField } from "./own-fields.js";
import { toolAnnotation } from "./tool-annotation-reads.js";
import type { ToolErrorPolicy, ToolRegistryOptions } from "./tools.js";
import type { JsonObject, ToolCall, ToolDefinition, ToolName, ToolResult } from "./types.js";

/** Opt-in retries inside one authorized tool call; absent means no retries. */
export interface ToolRetryOptions {
  readonly maxRetries: number;
  readonly initialDelayMs?: number; // default 1000; nonnegative finite milliseconds
  readonly backoffFactor?: number; // default 2; finite and >= 1
  readonly maxDelayMs?: number; // default 30000; nonnegative finite milliseconds
  readonly jitter?: boolean; // default true; uniform [0, capped delay)
  readonly retryOn?: (error: unknown, call: ToolCall) => boolean;
  /** When set, only these names retry; write, unannotated and `idempotent: false` tools always require explicit inclusion. */
  readonly tools?: readonly ToolName[];
  /** Test seam; the signal cancels a wait even if this implementation ignores it. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

export async function executeWithToolRetry(
  retry: ToolRetryOptions, tool: ToolDefinition, call: ToolCall, signal: AbortSignal | undefined,
  execute: (capture: ToolErrorPolicy) => Promise<ToolResult>, policy: ToolErrorPolicy,
  onAttempt?: (attempt: JsonObject) => void
): Promise<ToolResult> {
  retry = ownRetryOptions(retry);
  const initial = retry.initialDelayMs ?? 1000, factor = retry.backoffFactor ?? 2, maximum = retry.maxDelayMs ?? 30000;
  if (!Number.isSafeInteger(retry.maxRetries) || retry.maxRetries < 0 ||
      !Number.isFinite(initial) || initial < 0 || !Number.isFinite(factor) || factor < 1 ||
      !Number.isFinite(maximum) || maximum < 0) throw new RangeError("Invalid toolRetry limits.");
  const eligible = retry.tools === undefined
    ? toolAnnotation(tool, "readOnly") === true && toolAnnotation(tool, "destructive") !== true && toolAnnotation(tool, "idempotent") !== false
    : retry.tools.includes(call.name);
  const attempts: JsonObject[] = [];
  const startedAt = Date.now();
  let delay = Math.min(initial, maximum);
  // One record of the one-key model requests every attempt starts, as withStepRetry keeps: an attempt that may have sent one
  // (dispatched, unknown or final, or no answer yet) ends the retrying, even when that request succeeded.
  const oneKeyAttempts = createOneKeyGatewayAttemptRecord();
  const attemptErrors: unknown[] = [];
  for (;;) {
    signal?.throwIfAborted();
    let failed = false, failure: unknown;
    // Each execution owns and cleans its own timeout, media reservations and emitter before returning.
    const result = await oneKeyAttempts.run(() => execute((error) => { failed = true; failure = error; return "return"; }));
    if (failed) attemptErrors.push(failure);
    const attempt = { attempt: attempts.length + 1, ok: result.ok, durationMs: result.metadata?.durationMs ?? 0 };
    attempts.push(attempt);
    onAttempt?.(attempt);
    signal?.throwIfAborted();
    const terminal = !failed || attempts.length > retry.maxRetries || !eligible ||
      result.metadata?.timedOut === true || result.metadata?.mediaAdmissionRejected === true ||
      result.metadata?.requiredResultMediaMissing !== undefined ||
      abortOrTimeoutOrOpaque(failure) ||
      // Asked before `retryOn`, which can only narrow it.
      oneKeyAttempts.forbidden() || oneKeyRequestMayHaveBeenSent(failure, attemptErrors) ||
      !(retry.retryOn?.(failure, call) ?? true);
    const finish = () => {
      if (failed && (typeof policy === "function" ? policy(failure, call) : policy) === "raise") throw failure;
      return { ...result, id: call.id, metadata: { ...result.metadata, durationMs: Math.max(0, Date.now() - startedAt), retryAttempts: attempts } };
    };
    if (terminal) return finish();
    const wait = delay * (retry.jitter === false ? 1 : (retry.random ?? Math.random)());
    await waitForRetry(wait, signal, retry.sleep);
    // A child of the failed attempt can send a one-key request during the wait: read the record again.
    if (oneKeyAttempts.forbidden()) return finish();
    delay = Math.min(maximum, delay * factor);
  }
}

/**
 * A failed one-key model request that may have been sent, anywhere in the error's `cause` chain or `errors` or in an earlier
 * attempt's error: another attempt could send it again. As withStepRetry asks before `retryIf`.
 */
function oneKeyRequestMayHaveBeenSent(error: unknown, errors: readonly unknown[]): boolean {
  if (isOneKeyReplayForbidden(error) || isOneKeyResendForbidden(...errors)) return true;
  const dispatched = modelRequestDispatchState(error, true);
  return dispatched === true || dispatched === "unknown";
}

/** The retry options' own fields only: a value Object.prototype carries (a polluted `tools` allowlist) never widens retries. */
function ownRetryOptions(retry: ToolRetryOptions): ToolRetryOptions {
  const own: Record<string, unknown> = Object.create(null);
  for (const key of ["maxRetries", "initialDelayMs", "backoffFactor", "maxDelayMs", "jitter", "retryOn", "tools", "sleep", "random"] as const) {
    const value = ownField(retry, key);
    if (value !== undefined) own[key] = value;
  }
  return own as unknown as ToolRetryOptions;
}

/** Abort and timeout failures are final; so is an error whose name cannot be read, which keeps its original failure. */
function abortOrTimeoutOrOpaque(failure: unknown): boolean {
  if (!(failure instanceof Error)) return false;
  try {
    const name = failure.name;
    return name === "AbortError" || name === "TimeoutError";
  } catch {
    return true;
  }
}

async function waitForRetry(ms: number, signal: AbortSignal | undefined, injected: ToolRetryOptions["sleep"]): Promise<void> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const waiting = injected === undefined ? new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }) : Promise.resolve().then(() => injected(ms, signal));
    await Promise.race([waiting, aborted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

// The options each registry was constructed with, so a caller that runs the retry loop itself (the runtime, when
// wrapToolExecution hooks wrap each attempt) settles a final failure with the policy the registry would use.
const registryOptions = new WeakMap<object, ToolRegistryOptions>();

/** Records the options `registry` was constructed with. Called by the `ToolRegistry` constructor. */
export function recordToolRegistryOptions(registry: object, options: ToolRegistryOptions): void {
  registryOptions.set(registry, options);
}

/**
 * The error policy `registry.execute` settles a retried call with: the call's own `toolErrors`, else the registry's,
 * else "return".
 */
export function registryToolErrorPolicy(registry: object, callPolicy: ToolErrorPolicy | undefined): ToolErrorPolicy {
  return callPolicy ?? registryOptions.get(registry)?.toolErrors ?? "return";
}
