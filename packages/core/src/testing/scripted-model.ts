/**
 * Model providers for tests that need no key and no network: `scriptedModel` plays back the turns you
 * script, in order, and `functionModel` answers every call from one function of the request. Both
 * record a snapshot of every request, so a test can check what the model was shown.
 */
import type { Modality, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "../types.js";

/** What a scripted turn returns: a `ModelResponse` whose `content` may be left out (it defaults to `""`). */
export type ScriptedReply = Omit<ModelResponse, "content"> & { readonly content?: ModelResponse["content"] };

/** Context passed to a turn function. */
export interface ScriptedCallContext {
  /** The 1-based number of this model call. */
  readonly call: number;
}

/** A turn function: reads the request (for example the tool results the runtime just sent back) and returns the reply. */
export type ScriptedTurnFunction = (
  request: ModelRequest,
  context: ScriptedCallContext
) => ScriptedReply | string | Error | Promise<ScriptedReply | string | Error>;

/**
 * One scripted model call: a reply, a string (shorthand for `{ content }`), an Error (thrown, to simulate a
 * failing provider), or a function of the request that returns any of those.
 */
export type ScriptedTurn = ScriptedReply | string | Error | ScriptedTurnFunction;

/** The options both scripted providers share. */
interface ScriptedProviderOptions {
  /**
   * Add a `stream()` method that yields the reply as word deltas, then its tool calls, then a completed
   * event. It is opt-in because the runtime prefers `stream()` whenever a provider has one.
   *
   * @default false
   */
  readonly stream?: boolean;
  /**
   * The modalities the provider accepts.
   *
   * @default ["text"]
   */
  readonly supports?: readonly Modality[];
}

/** Any other `ModelProvider` field, such as `billing` or `capabilities`, copied onto the provider as is. */
type ExtraProviderFields = Partial<Omit<ModelProvider, "id" | "supports" | "generate" | "stream">>;

/** Options for {@link scriptedModel}. Any other `ModelProvider` field (for example `billing`) is copied onto the provider as is. */
export type ScriptedModelOptions = ScriptedProviderOptions & ExtraProviderFields & {
  /**
   * The provider id. An agent selects the provider with `model: provider.id`.
   *
   * @default "scripted"
   */
  readonly id?: string;
  /** One entry per model call, in order. At least one. */
  readonly turns: readonly ScriptedTurn[];
};

/** Options for {@link functionModel}. Any other `ModelProvider` field is copied onto the provider as is. */
export type FunctionModelOptions = ScriptedProviderOptions & ExtraProviderFields & {
  /**
   * The provider id. An agent selects the provider with `model: provider.id`.
   *
   * @default "function"
   */
  readonly id?: string;
  /** Answers every model call; the same return forms as a {@link ScriptedTurn} function. Throw to fail the call. */
  readonly respond: ScriptedTurnFunction;
};

/** A provider that records what it was asked. */
export interface ScriptedModel extends ModelProvider {
  /** A snapshot of every request in call order; `messages` and `tools` are copied when the call is made. */
  readonly requests: readonly ModelRequest[];
  /** How many times the runtime has called this model. */
  readonly calls: number;
}

/**
 * A model that plays back scripted turns in order and records every request.
 *
 * Each call takes the next entry of `turns`. The provider keeps a snapshot of every request on
 * `requests` (the runtime keeps appending to its message list after the call, so the snapshot is what
 * the model actually saw) and throws a clear error when the run asks for more calls than you scripted.
 */
export function scriptedModel(options: ScriptedModelOptions): ScriptedModel {
  const { id = "scripted", turns, ...rest } = options;
  if (!Array.isArray(turns) || turns.length === 0) {
    throw new Error(`scriptedModel "${id}": pass turns: [...] with at least one scripted reply.`);
  }
  return buildScriptedProvider(`scriptedModel "${id}"`, id, rest, (call) => {
    if (call > turns.length) {
      throw new Error(
        `scriptedModel "${id}": script exhausted. The run asked for model call ${call}, ` +
          `but only ${turns.length} turn(s) are scripted. Add a turn, or find out why the agent kept going.`
      );
    }
    return turns[call - 1]!;
  });
}

/**
 * A model whose every reply comes from one function of the request. It never runs out, and records every
 * request the way {@link scriptedModel} does.
 */
export function functionModel(options: FunctionModelOptions): ScriptedModel {
  const { id = "function", respond, ...rest } = options;
  if (typeof respond !== "function") {
    throw new Error(`functionModel "${id}": pass respond: (request, { call }) => reply.`);
  }
  return buildScriptedProvider(`functionModel "${id}"`, id, rest, () => respond);
}

/** The provider both factories return: `turnFor(call)` picks the entry that answers call number `call`. */
function buildScriptedProvider(
  label: string,
  id: string,
  options: ScriptedProviderOptions & ExtraProviderFields,
  turnFor: (call: number) => ScriptedTurn
): ScriptedModel {
  const { stream = false, streamDelayMs, supports = ["text"], ...providerFields } = options; const delayMs = validateStreamDelayMs(label, streamDelayMs);
  const requests: ModelRequest[] = [];

  async function next(request: ModelRequest): Promise<ModelResponse> {
    requests.push({ ...request, messages: [...request.messages], tools: [...(request.tools ?? [])] });
    const call = requests.length;
    const entry = turnFor(call);
    const reply = typeof entry === "function" ? await entry(request, { call }) : entry;
    if (reply instanceof Error) throw reply;
    if (typeof reply === "string") return { content: reply };
    if (reply === null || typeof reply !== "object") {
      throw new Error(`${label}: turn ${call} returned ${String(reply)}; return { content, toolCalls? } or a string.`);
    }
    return { ...reply, content: reply.content ?? "" };
  }

  const provider: ScriptedModel & { stream?: ModelProvider["stream"] } = {
    ...providerFields,
    id,
    supports,
    requests,
    /** How many times the runtime has called this model so far. */
    get calls() {
      return requests.length;
    },
    generate: next
  };

  if (stream) {
    provider.stream = async function* streamScripted(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const response = await next(request);
      if (typeof response.content === "string") {
        for (const piece of response.content.match(/\s*\S+\s*/g) ?? []) {
          if (delayMs > 0) await waitStreamDelay(delayMs, request.signal); yield { kind: "model.stream.delta", content: piece };
        }
      } else if (response.content.length > 0) {
        if (delayMs > 0) await waitStreamDelay(delayMs, request.signal); yield { kind: "model.stream.delta", content: response.content };
      }
      for (const toolCall of response.toolCalls ?? []) {
        yield { kind: "model.stream.tool_call", toolCall };
      }
      yield { kind: "model.stream.completed", response };
    };
  }
  return provider;
}

interface ScriptedProviderOptions {
  /**
   * Milliseconds to wait before yielding each `model.stream.delta` event when `stream` is `true`, so a
   * demo shows incremental streaming. Tool-call and completed events are not delayed, and an aborted
   * `request.signal` stops the wait promptly. Omit or set `0` for no timer.
   *
   * @default 0
   */
  readonly streamDelayMs?: number;
}

function validateStreamDelayMs(label: string, value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label}: streamDelayMs must be a non-negative finite number.`);
  }
  return value;
}

function streamAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException(typeof signal.reason === "string" ? signal.reason : "Model provider stream aborted.", "AbortError");
}

function waitStreamDelay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(streamAbortError(signal));
  return new Promise<void>((resolve, reject) => {
    if (signal === undefined) {
      setTimeout(resolve, ms);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(streamAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
