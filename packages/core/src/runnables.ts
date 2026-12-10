import { mapWithConcurrency } from "./elastic-society.js";
import { withModelFallbacks } from "./model-fallbacks.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { carryOneKeyGatewayEvidence, isOneKeyResendForbidden } from "./one-key-gateway-evidence.js";
import { isOneKeyFailoverForbidden } from "./one-key-gateway.js";
import type { OutputParser } from "./output-parsers.js";
import { ownField } from "./own-fields.js";
import type { ChatPromptTemplate, PromptTemplate, PromptTemplateValues } from "./prompt-templates.js";
import type { AgentSpec, ContentPart, Message, ModelProvider, ModelProviderBillingSource, ModelRequest, ModelResponse } from "./types.js";

/** Per-call options of every runnable method. */
export interface RunnableOptions {
  /** Stops pending steps. A step that is running sees it through its own options or its provider request. */
  readonly signal?: AbortSignal;
}

/** Options of `batch`. */
export interface RunnableBatchOptions extends RunnableOptions {
  /** Most inputs in flight at once. A positive safe integer; omit it for no cap. */
  readonly maxConcurrency?: number;
  /**
   * Put an `Error` in the slot of each failed input and keep the other results. When false or omitted, the
   * batch rejects on the first error and starts no new input after it. A caller abort always rejects.
   */
  readonly returnExceptions?: boolean;
}

/** Options of `withRetry`. */
export interface RunnableRetryOptions {
  /** Total attempts including the first, a positive safe integer. Default 3. */
  readonly maxAttempts?: number;
  /**
   * Wait between attempts in ms. A plain step waits this long every time, and the default is 0. On a model step
   * it is the base of the model retry wrapper's backoff: the wait doubles with each retry, is capped at 8000 ms,
   * and is raised to a Retry-After the provider sent. Without it a model step keeps the wrapper's own base.
   */
  readonly delayMs?: number;
  /**
   * Decides whether an error is retried. Default: every error of a plain step. On a plain step the one-key replay
   * and resend refusals are checked first, so this option can narrow retries but not add one. A model step keeps the model
   * retry wrapper's rule: a transient error that is also marked `replaySafe: true`. On a model step this option
   * replaces only the transient check, so an error that is not marked `replaySafe: true` is still not retried.
   * An aborted signal is never retried.
   */
  readonly shouldRetry?: (error: unknown) => boolean;
  /** Replaces the wait, for tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A function or runnable accepted wherever a step is expected. A function becomes a {@link runnableLambda}. */
export type RunnableLike<I, O> = Runnable<I, O> | ((input: I, options: RunnableOptions) => O | Promise<O>);

/** The result type of a {@link RunnableLike}. */
export type RunnableLikeOutput<T> = T extends RunnableLike<never, infer O> ? O : never;

/** One step with a uniform way to call it: one input, a batch, or a stream of chunks. */
export interface Runnable<I, O> {
  /** Run once and return the result. */
  invoke(input: I, options?: RunnableOptions): Promise<O>;
  /** Run each input, in input order. With `returnExceptions: true`, a failed slot holds an `Error`. */
  batch(inputs: readonly I[], options: RunnableBatchOptions & { readonly returnExceptions: true }): Promise<Array<O | Error>>;
  /** Run each input, in input order. The batch rejects on the first error unless `returnExceptions` is true. */
  batch(inputs: readonly I[], options?: RunnableBatchOptions): Promise<O[]>;
  /** Yield the result in chunks. A step that cannot stream yields one final chunk. */
  stream(input: I, options?: RunnableOptions): AsyncIterable<O>;
  /** Run this step, then `next` on its result. Same as {@link runnableSequence}. */
  pipe<N>(next: RunnableLike<O, N>): Runnable<I, N>;
  /**
   * Run this step again after an error, up to `maxAttempts` times. A plain step also stops at the one-key replay
   * and resend refusals, before `shouldRetry` runs: a dispatched, final or unknown-state request is not billed again.
   */
  withRetry(options?: RunnableRetryOptions): Runnable<I, O>;
  /**
   * Run `fallbacks` in order after this step fails, until one succeeds. A plain step also stops at the one-key
   * failover refusal: the failure is rethrown before a fallback that the refusal rules out, judged by the billing
   * source of each step's model provider (unknown when it cannot be found).
   */
  withFallbacks(fallbacks: readonly Runnable<I, O>[]): Runnable<I, O>;
}

/** What {@link modelRunnable} accepts: a user message, or a whole conversation. */
export type ModelRunnableInput = string | readonly Message[];

/** Options of {@link modelRunnable}. */
export interface ModelRunnableOptions {
  /** The agent spec put on each request. Default: a bare spec named after the provider, with no instructions. */
  readonly agent?: AgentSpec;
}

const TRANSFORM = Symbol("omega.runnable.transform");
type Transform<I, O> = (chunks: AsyncIterable<I>, options: RunnableOptions) => AsyncIterable<O>;

function normalize(options: RunnableOptions | undefined): RunnableOptions {
  const signal = options === undefined ? undefined : ownField(options, "signal");
  return signal === undefined ? {} : { signal };
}

function signalOf(options: RunnableOptions): AbortSignal | undefined {
  return ownField(options, "signal");
}

function isRunnable(value: unknown): value is Runnable<unknown, unknown> {
  return typeof value === "object" && value !== null
    && ["invoke", "batch", "stream", "pipe"].every((key) => typeof (value as Record<string, unknown>)[key] === "function");
}

function toRunnable<I, O>(like: RunnableLike<I, O>, name: string): Runnable<I, O> {
  if (typeof like === "function") return new Lambda(like);
  if (isRunnable(like)) return like as Runnable<I, O>;
  throw new TypeError(`${name} must be a runnable or a function`);
}

async function* once<T>(value: T): AsyncIterable<T> { yield value; }

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  const content = typeof value === "object" && value !== null ? ownField(value as { content?: unknown }, "content") : undefined;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as ContentPart[]).map((part) => (part.type === "text" ? part.text : "")).join("");
  }
  throw new TypeError("Expected text or a model response");
}

function isChunkWithContent(value: unknown): value is { content: string | ContentPart[] } {
  return typeof value === "object" && value !== null && ["string", "object"].includes(typeof ownField(value as { content?: unknown }, "content"));
}

/** Join two stream chunks: strings and model chunks concatenate their text, anything else keeps the later chunk. */
function merge<T>(left: T, right: T): T {
  if (typeof left === "string" && typeof right === "string") return (left + right) as T;
  if (isChunkWithContent(left) && isChunkWithContent(right)) {
    return { ...right, content: textOf(left) + textOf(right) } as T;
  }
  return right;
}

abstract class Base<I, O> implements Runnable<I, O> {
  abstract invoke(input: I, options?: RunnableOptions): Promise<O>;

  async *stream(input: I, options?: RunnableOptions): AsyncIterable<O> {
    yield await this.invoke(input, options);
  }

  /** Default chunk handling: collect the input chunks into one input, then stream that. */
  [TRANSFORM](chunks: AsyncIterable<I>, options: RunnableOptions): AsyncIterable<O> {
    const self = this;
    return (async function* () {
      let merged: { value: I } | undefined;
      for await (const chunk of chunks) merged = merged === undefined ? { value: chunk } : { value: merge(merged.value, chunk) };
      if (merged === undefined) throw new TypeError("A runnable received no input chunks");
      yield* self.stream(merged.value, options);
    })();
  }

  batch(inputs: readonly I[], options: RunnableBatchOptions & { readonly returnExceptions: true }): Promise<Array<O | Error>>;
  batch(inputs: readonly I[], options?: RunnableBatchOptions): Promise<O[]>;
  async batch(inputs: readonly I[], options: RunnableBatchOptions = {}): Promise<Array<O | Error>> {
    if (!Array.isArray(inputs)) throw new TypeError("inputs must be an array");
    const configured = ownField(options, "maxConcurrency");
    const limit = configured === undefined ? Number.POSITIVE_INFINITY : configured;
    if (!Number.isSafeInteger(limit) && limit !== Number.POSITIVE_INFINITY || limit < 1) {
      throw new RangeError("maxConcurrency must be a positive safe integer");
    }
    const returnExceptions = ownField(options, "returnExceptions") === true;
    const caller = ownField(options, "signal");
    caller?.throwIfAborted();
    const controller = new AbortController();
    const signal = caller === undefined ? controller.signal : AbortSignal.any([caller, controller.signal]);
    let failure: { readonly error: unknown } | undefined;
    let reject!: (error: unknown) => void;
    const first = new Promise<never>((_, no) => { reject = no; });
    const run = mapWithConcurrency(inputs, limit, async (input) => {
      if (failure !== undefined || caller?.aborted === true) return undefined;
      try {
        return await this.invoke(input, { signal });
      } catch (error) {
        if (returnExceptions) return error instanceof Error ? error : new Error(String(error), { cause: error });
        if (failure === undefined) {
          failure = { error };
          reject(error);
          controller.abort(error);
        }
        return undefined;
      }
    });
    const results = await Promise.race([run, first]);
    caller?.throwIfAborted();
    return results as Array<O | Error>;
  }

  pipe<N>(next: RunnableLike<O, N>): Runnable<I, N> {
    return runnableSequence(this as Runnable<I, O>, toRunnable(next, "next"));
  }

  withRetry(options: RunnableRetryOptions = {}): Runnable<I, O> {
    return new Retrying(this, options);
  }

  withFallbacks(fallbacks: readonly Runnable<I, O>[]): Runnable<I, O> {
    return new Fallbacks(this, fallbacks);
  }
}

function transformOf<I, O>(step: Runnable<I, O>): Transform<I, O> {
  if (step instanceof Base) return (chunks, options) => step[TRANSFORM](chunks, options);
  return (chunks, options) => Base.prototype[TRANSFORM].call(step, chunks, options) as AsyncIterable<O>;
}

class Lambda<I, O> extends Base<I, O> {
  constructor(private readonly fn: (input: I, options: RunnableOptions) => O | Promise<O>) { super(); }
  async invoke(input: I, options?: RunnableOptions): Promise<O> {
    const normalized = normalize(options);
    signalOf(normalized)?.throwIfAborted();
    return this.fn(input, normalized);
  }
}

/** A prompt or chat prompt template as a step: it formats values and runs no provider. */
class PromptStep<O> extends Lambda<PromptTemplateValues, O> {}

class Sequence extends Base<unknown, unknown> {
  constructor(readonly steps: readonly Runnable<unknown, unknown>[]) { super(); }
  async invoke(input: unknown, options?: RunnableOptions): Promise<unknown> {
    const normalized = normalize(options);
    const signal = signalOf(normalized);
    let value = input;
    for (const step of this.steps) {
      signal?.throwIfAborted();
      value = await step.invoke(value, normalized);
    }
    return value;
  }
  override stream(input: unknown, options?: RunnableOptions): AsyncIterable<unknown> {
    return this[TRANSFORM](once(input), normalize(options));
  }
  override [TRANSFORM](chunks: AsyncIterable<unknown>, options: RunnableOptions): AsyncIterable<unknown> {
    const steps = this.steps;
    const signal = signalOf(options);
    return (async function* () {
      signal?.throwIfAborted();
      let current = chunks;
      for (const step of steps) current = transformOf(step)(current, options);
      for await (const chunk of current) {
        signal?.throwIfAborted();
        yield chunk;
      }
    })();
  }
}

class Parallel extends Base<unknown, Record<string, unknown>> {
  constructor(private readonly steps: ReadonlyArray<readonly [string, Runnable<unknown, unknown>]>) { super(); }
  async invoke(input: unknown, options?: RunnableOptions): Promise<Record<string, unknown>> {
    const caller = signalOf(normalize(options));
    caller?.throwIfAborted();
    const controller = new AbortController();
    const signal = caller === undefined ? controller.signal : AbortSignal.any([caller, controller.signal]);
    const entries = await Promise.all(this.steps.map(async ([key, step]) => {
      try {
        return [key, await step.invoke(input, { signal })] as const;
      } catch (error) {
        controller.abort(error); // Stops the sibling steps; the first error is the one Promise.all reports.
        throw error;
      }
    }));
    return Object.fromEntries(entries);
  }
}

class Assign extends Base<Record<string, unknown>, Record<string, unknown>> {
  private readonly extras: Parallel;
  constructor(mapping: Record<string, RunnableLike<never, unknown>>) {
    super();
    this.extras = parallelOf(mapping);
  }
  async invoke(input: Record<string, unknown>, options?: RunnableOptions): Promise<Record<string, unknown>> {
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new TypeError("assign expects an object input");
    return { ...input, ...await this.extras.invoke(input, options) };
  }
}

class Passthrough<I> extends Base<I, I> {
  async invoke(input: I, options?: RunnableOptions): Promise<I> {
    signalOf(normalize(options))?.throwIfAborted();
    return input;
  }
  override [TRANSFORM](chunks: AsyncIterable<I>, options: RunnableOptions): AsyncIterable<I> {
    const signal = signalOf(options);
    return (async function* () {
      for await (const chunk of chunks) {
        signal?.throwIfAborted();
        yield chunk;
      }
    })();
  }
  /** Keep the input object and add one key per mapping entry, each computed from the input. */
  assign<M extends Record<string, RunnableLike<I, unknown>>>(mapping: M): Runnable<I, I & { [K in keyof M]: RunnableLikeOutput<M[K]> }> {
    return new Assign(mapping as Record<string, RunnableLike<never, unknown>>) as unknown as Runnable<I, I & { [K in keyof M]: RunnableLikeOutput<M[K]> }>;
  }
}

class Branch<I, O> extends Base<I, O> {
  constructor(
    private readonly branches: ReadonlyArray<readonly [(input: I, options: RunnableOptions) => boolean | Promise<boolean>, Runnable<I, O>]>,
    private readonly fallback: Runnable<I, O>
  ) { super(); }
  private async pick(input: I, options: RunnableOptions): Promise<Runnable<I, O>> {
    const signal = signalOf(options);
    for (const [condition, step] of this.branches) {
      signal?.throwIfAborted();
      if (await condition(input, options)) return step;
    }
    signal?.throwIfAborted();
    return this.fallback;
  }
  async invoke(input: I, options?: RunnableOptions): Promise<O> {
    const normalized = normalize(options);
    return (await this.pick(input, normalized)).invoke(input, normalized);
  }
  override async *stream(input: I, options?: RunnableOptions): AsyncIterable<O> {
    const normalized = normalize(options);
    yield* (await this.pick(input, normalized)).stream(input, normalized);
  }
}

function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retrySettings(options: RunnableRetryOptions) {
  const configured = ownField(options, "maxAttempts");
  const maxAttempts = configured === undefined ? 3 : configured;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new RangeError("maxAttempts must be a positive safe integer");
  const delayMs = ownField(options, "delayMs");
  if (delayMs !== undefined && (!Number.isFinite(delayMs) || delayMs < 0)) throw new RangeError("delayMs must be a finite number of at least 0");
  return { maxAttempts, delayMs, shouldRetry: ownField(options, "shouldRetry"), sleep: ownField(options, "sleep") };
}

/**
 * Whether running the request again after `errors` (the latest last) is refused: a one-key replay or resend
 * refusal, or one-key evidence that the latest request was dispatched or that its dispatch state is unknown.
 */
function resendForbidden(errors: readonly unknown[]): boolean {
  const dispatched = modelRequestDispatchState(errors[errors.length - 1], true);
  return dispatched === true || dispatched === "unknown" || isOneKeyResendForbidden(...errors);
}

/**
 * The billing source of the model provider a step runs, found through sequences and retries. Undefined (unknown)
 * when no model step is found, when the model steps found disagree, or when a step could hide another provider.
 */
function billingOf(step: Runnable<unknown, unknown>): ModelProviderBillingSource | undefined {
  const sources = new Set(modelBillingSources(step));
  return sources.size === 1 ? [...sources][0] : undefined;
}

function modelBillingSources(step: Runnable<unknown, unknown>): Array<ModelProviderBillingSource | undefined> {
  if (step instanceof ModelStep) return [ownField(step.provider, "billingSource")];
  if (step instanceof Retrying) return modelBillingSources(step.inner);
  if (step instanceof Sequence) return step.steps.flatMap(modelBillingSources);
  // Prompts, parsers and passthroughs run no provider; any other step, a function step included, may run one
  // this code cannot see.
  return step instanceof PromptStep || step instanceof Passthrough || step instanceof TextParser ? [] : [undefined];
}

class Retrying<I, O> extends Base<I, O> {
  private readonly settings: ReturnType<typeof retrySettings>;
  constructor(readonly inner: Runnable<I, O>, options: RunnableRetryOptions) {
    super();
    this.settings = retrySettings(options);
  }
  /**
   * Whether to try again after `errors` (this call's failures, the latest last) on attempt `attempt`; waits first
   * when it does. The one-key replay and resend refusals run before `shouldRetry`, which can only narrow them.
   */
  private async again(errors: readonly unknown[], attempt: number, signal: AbortSignal | undefined): Promise<boolean> {
    const { maxAttempts, delayMs = 0, shouldRetry, sleep } = this.settings;
    const error = errors[errors.length - 1];
    if (attempt >= maxAttempts || signal?.aborted === true || resendForbidden(errors) || (shouldRetry !== undefined && !shouldRetry(error))) return false;
    if (sleep !== undefined) await sleep(delayMs);
    else if (delayMs > 0) await abortableSleep(delayMs, signal);
    return true;
  }
  async invoke(input: I, options?: RunnableOptions): Promise<O> {
    const normalized = normalize(options);
    const signal = signalOf(normalized);
    const errors: unknown[] = [];
    for (let attempt = 1; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        return await this.inner.invoke(input, normalized);
      } catch (error) {
        errors.push(error);
        if (!await this.again(errors, attempt, signal)) throw error;
      }
    }
  }
  override async *stream(input: I, options?: RunnableOptions): AsyncIterable<O> {
    const normalized = normalize(options);
    const signal = signalOf(normalized);
    const errors: unknown[] = [];
    for (let attempt = 1; ; attempt += 1) {
      signal?.throwIfAborted();
      let emitted = false;
      try {
        for await (const chunk of this.inner.stream(input, normalized)) { emitted = true; yield chunk; }
        return;
      } catch (error) {
        errors.push(error);
        // A chunk already reached the consumer, so a replay would repeat output.
        if (emitted || !await this.again(errors, attempt, signal)) throw error;
      }
    }
  }
}

class Fallbacks<I, O> extends Base<I, O> {
  private readonly chain: readonly Runnable<I, O>[];
  constructor(primary: Runnable<I, O>, fallbacks: readonly Runnable<I, O>[]) {
    super();
    if (!Array.isArray(fallbacks)) throw new TypeError("fallbacks must be an array of runnables");
    this.chain = [primary, ...fallbacks.map((fallback, index) => toRunnable<I, O>(fallback, `fallbacks[${index}]`))];
  }
  /**
   * Rethrow a failure that a one-key failover refusal keeps from moving on to the step after `index`, mirroring
   * the model fallback wrapper: every earlier failure is checked against the next step's billing source, which is
   * unknown when it has no single model provider, and so is the end of the chain.
   */
  private checkFailover(errors: readonly unknown[], index: number): void {
    const next = this.chain[index + 1];
    const to = next === undefined ? undefined : billingOf(next);
    errors.forEach((error, failed) => {
      if (isOneKeyFailoverForbidden(error, { from: billingOf(this.chain[failed]!), to })) throw error;
    });
  }
  async invoke(input: I, options?: RunnableOptions): Promise<O> {
    const normalized = normalize(options);
    const signal = signalOf(normalized);
    const errors: unknown[] = [];
    for (const [index, step] of this.chain.entries()) {
      signal?.throwIfAborted();
      try {
        return await step.invoke(input, normalized);
      } catch (error) {
        if (signal?.aborted === true) throw error;
        errors.push(error);
        this.checkFailover(errors, index);
      }
    }
    throw new AggregateError(errors, "All runnables failed.");
  }
  override async *stream(input: I, options?: RunnableOptions): AsyncIterable<O> {
    const normalized = normalize(options);
    const signal = signalOf(normalized);
    const errors: unknown[] = [];
    for (const [index, step] of this.chain.entries()) {
      signal?.throwIfAborted();
      let emitted = false;
      try {
        for await (const chunk of step.stream(input, normalized)) { emitted = true; yield chunk; }
        return;
      } catch (error) {
        if (emitted || signal?.aborted === true) throw error;
        errors.push(error);
        this.checkFailover(errors, index);
      }
    }
    throw new AggregateError(errors, "All runnables failed.");
  }
}

class ModelStep extends Base<ModelRunnableInput, ModelResponse> {
  constructor(readonly provider: ModelProvider, readonly options: ModelRunnableOptions) { super(); }

  private request(input: ModelRunnableInput, options: RunnableOptions): ModelRequest {
    let messages: Message[];
    if (typeof input === "string") messages = [{ role: "user", content: input }];
    else if (Array.isArray(input)) messages = [...input];
    else throw new TypeError("A model step takes a string or an array of messages");
    const signal = signalOf(options);
    return {
      agent: ownField(this.options, "agent") ?? { id: "runnable-model", name: "Runnable model", instructions: "", model: this.provider.id },
      messages, tools: [], modalities: ["text"],
      ...(signal === undefined ? {} : { signal })
    };
  }

  async invoke(input: ModelRunnableInput, options?: RunnableOptions): Promise<ModelResponse> {
    const normalized = normalize(options);
    signalOf(normalized)?.throwIfAborted();
    return this.provider.generate(this.request(input, normalized));
  }

  /** Yields `{ content }` text chunks. The completed response is yielded only when no delta arrived. */
  override async *stream(input: ModelRunnableInput, options?: RunnableOptions): AsyncIterable<ModelResponse> {
    const normalized = normalize(options);
    const signal = signalOf(normalized);
    signal?.throwIfAborted();
    const request = this.request(input, normalized);
    if (this.provider.stream === undefined) { yield await this.provider.generate(request); return; }
    let sawDelta = false;
    let completed: ModelResponse | undefined;
    for await (const event of this.provider.stream(request)) {
      signal?.throwIfAborted();
      if (event.kind === "model.stream.delta" && event.content !== undefined) {
        sawDelta = true;
        yield { content: event.content };
      } else if (event.kind === "model.stream.completed") completed = event.response;
      // The event's one-key evidence goes with the error, so a retry or fallback around this step can read it.
      else if (event.kind === "model.stream.failed") throw carryOneKeyGatewayEvidence(event, new Error(event.error ?? "Model stream failed."));
    }
    if (!sawDelta) yield completed ?? { content: "" };
  }

  // Retry and fallback reuse the model wrappers, which know which provider errors are transient.
  override withRetry(options: RunnableRetryOptions = {}): Runnable<ModelRunnableInput, ModelResponse> {
    const { maxAttempts, delayMs, shouldRetry, sleep } = retrySettings(options);
    return new ModelStep(createRetryingModelProvider(this.provider, {
      maxRetries: maxAttempts - 1,
      ...(delayMs === undefined ? {} : { baseDelayMs: delayMs }),
      ...(shouldRetry === undefined ? {} : { isTransient: shouldRetry }),
      ...(sleep === undefined ? {} : { sleep })
    }), this.options);
  }

  override withFallbacks(fallbacks: readonly Runnable<ModelRunnableInput, ModelResponse>[]): Runnable<ModelRunnableInput, ModelResponse> {
    // The wrapper sends the primary's request to every provider, so a fallback built with another `agent`
    // takes the generic path, which runs each step with its own options.
    const agent = ownField(this.options, "agent");
    if (Array.isArray(fallbacks) && fallbacks.every((fallback) => fallback instanceof ModelStep && ownField(fallback.options, "agent") === agent)) {
      return new ModelStep(withModelFallbacks(this.provider, fallbacks.map((fallback) => (fallback as ModelStep).provider)), this.options);
    }
    return super.withFallbacks(fallbacks);
  }
}

class TextParser<T> extends Base<string | ModelResponse, T> {
  constructor(private readonly parser: OutputParser<T> | undefined) { super(); }
  async invoke(input: string | ModelResponse, options?: RunnableOptions): Promise<T> {
    signalOf(normalize(options))?.throwIfAborted();
    const text = textOf(input);
    return this.parser === undefined ? text as T : this.parser.parse(text);
  }
  /** Without a parser each chunk's text passes through. A parser decodes whole text, so it yields once at the end. */
  override [TRANSFORM](chunks: AsyncIterable<string | ModelResponse>, options: RunnableOptions): AsyncIterable<T> {
    if (this.parser !== undefined) return super[TRANSFORM](chunks, options);
    const signal = signalOf(options);
    return (async function* () {
      for await (const chunk of chunks) {
        signal?.throwIfAborted();
        yield textOf(chunk) as T;
      }
    })();
  }
}

function parallelOf(mapping: Record<string, RunnableLike<never, unknown>>): Parallel {
  if (typeof mapping !== "object" || mapping === null || Array.isArray(mapping)) throw new TypeError("steps must be an object of runnables");
  return new Parallel(Object.keys(mapping).map((key) => [key, toRunnable(ownField(mapping, key) as RunnableLike<unknown, unknown>, `steps.${key}`)] as const));
}

/** Wrap a sync or async function as a step. The function gets the input and `{ signal }`. */
export function runnableLambda<I, O>(fn: (input: I, options: RunnableOptions) => O | Promise<O>): Runnable<I, O> {
  if (typeof fn !== "function") throw new TypeError("fn must be a function");
  return new Lambda(fn);
}

/** Run steps in order, each on the previous result. Nested sequences are flattened. Needs at least one step. */
export function runnableSequence<A, B>(first: RunnableLike<A, B>): Runnable<A, B>;
/** Two steps: `first`, then `second` on its result. */
export function runnableSequence<A, B, C>(first: RunnableLike<A, B>, second: RunnableLike<B, C>): Runnable<A, C>;
/** Three steps in order. */
export function runnableSequence<A, B, C, D>(first: RunnableLike<A, B>, second: RunnableLike<B, C>, third: RunnableLike<C, D>): Runnable<A, D>;
/** Four steps in order. */
export function runnableSequence<A, B, C, D, E>(first: RunnableLike<A, B>, second: RunnableLike<B, C>, third: RunnableLike<C, D>, fourth: RunnableLike<D, E>): Runnable<A, E>;
/** Five steps in order. */
export function runnableSequence<A, B, C, D, E, F>(first: RunnableLike<A, B>, second: RunnableLike<B, C>, third: RunnableLike<C, D>, fourth: RunnableLike<D, E>, fifth: RunnableLike<E, F>): Runnable<A, F>;
/** Six or more steps in order, with the types unchecked. */
export function runnableSequence(
  first: RunnableLike<never, unknown>, second: RunnableLike<never, unknown>, third: RunnableLike<never, unknown>,
  fourth: RunnableLike<never, unknown>, fifth: RunnableLike<never, unknown>, sixth: RunnableLike<never, unknown>,
  ...rest: ReadonlyArray<RunnableLike<never, unknown>>
): Runnable<unknown, unknown>;
export function runnableSequence(...steps: ReadonlyArray<RunnableLike<never, unknown>>): Runnable<unknown, unknown> {
  if (steps.length === 0) throw new TypeError("runnableSequence needs at least one step");
  const flat = steps.flatMap((step, index) => {
    const runnable = toRunnable(step as RunnableLike<unknown, unknown>, `steps[${index}]`);
    return runnable instanceof Sequence ? runnable.steps : [runnable];
  });
  return flat.length === 1 ? flat[0] as Runnable<unknown, unknown> : new Sequence(flat);
}

/** Run every step on the same input at the same time and return an object with one key per step. */
export function runnableParallel<I, M extends Record<string, RunnableLike<I, unknown>>>(steps: M): Runnable<I, { [K in keyof M]: RunnableLikeOutput<M[K]> }> {
  return parallelOf(steps as Record<string, RunnableLike<never, unknown>>) as unknown as Runnable<I, { [K in keyof M]: RunnableLikeOutput<M[K]> }>;
}

/** A step that returns its input unchanged. `.assign({ key: step })` keeps the input object and adds computed keys. */
export function runnablePassthrough<I>(): Runnable<I, I> & {
  assign<M extends Record<string, RunnableLike<I, unknown>>>(mapping: M): Runnable<I, I & { [K in keyof M]: RunnableLikeOutput<M[K]> }>;
} {
  return new Passthrough<I>();
}

/**
 * Pick a step by condition. Pass `[condition, step]` pairs, then a fallback step as the last argument. The first
 * condition that returns true picks its step, and the fallback runs when none does.
 */
export function runnableBranch<I, O>(
  ...branches: [...Array<readonly [(input: I, options: RunnableOptions) => boolean | Promise<boolean>, RunnableLike<I, O>]>, RunnableLike<I, O>]
): Runnable<I, O> {
  const fallback = branches[branches.length - 1];
  if (fallback === undefined || Array.isArray(fallback)) throw new TypeError("runnableBranch needs a fallback step as its last argument");
  const pairs = branches.slice(0, -1).map((entry, index) => {
    const pair = entry as readonly [(input: I, options: RunnableOptions) => boolean | Promise<boolean>, RunnableLike<I, O>];
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "function") throw new TypeError(`branches[${index}] must be a [condition, step] pair`);
    return [pair[0], toRunnable(pair[1], `branches[${index}]`)] as const;
  });
  return new Branch(pairs, toRunnable(fallback as RunnableLike<I, O>, "fallback"));
}

/** A prompt template as a step: values in, the filled text out. */
export function promptRunnable(template: PromptTemplate): Runnable<PromptTemplateValues, string> {
  return new PromptStep((values: PromptTemplateValues) => template.format(values));
}

/** A chat prompt template as a step: values in, the message list out. */
export function chatPromptRunnable(template: ChatPromptTemplate): Runnable<PromptTemplateValues, Message[]> {
  return new PromptStep((values: PromptTemplateValues) => template.formatMessages(values));
}

/**
 * A model provider as a step. A string input becomes one user message and an array is sent as the conversation,
 * with no tools. `stream` yields `{ content }` text chunks. `withRetry` and `withFallbacks` wrap the provider with
 * the model retry and fallback wrappers, so only transient errors trigger them by default.
 */
export function modelRunnable(provider: ModelProvider, options: ModelRunnableOptions = {}): Runnable<ModelRunnableInput, ModelResponse> {
  return new ModelStep(provider, options);
}

/**
 * Turn text, or a model response, into a value. With no parser it is the string parser: it returns the text and
 * streams each chunk. With an {@link OutputParser} it decodes the whole text and yields once, when the text ends.
 */
export function parserRunnable(): Runnable<string | ModelResponse, string>;
/** Decode the text with `parser`. */
export function parserRunnable<T>(parser: OutputParser<T>): Runnable<string | ModelResponse, T>;
export function parserRunnable<T>(parser?: OutputParser<T>): Runnable<string | ModelResponse, T | string> {
  return new TextParser<T | string>(parser);
}
