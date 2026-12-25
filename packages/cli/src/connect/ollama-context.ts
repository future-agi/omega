import {
  carryModelProviderDefaults,
  carryProviderRequestMask,
  createOllamaChatProvider,
  keepInternalCallsOnGenerate,
  ModelStreamStalledError,
  resolveModelStreamStallLimits,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { clientModelTotalTimeoutMs } from "../model-total-timeout.js";

/**
 * Room for the chat on an Ollama server.
 *
 * Ollama loads a model with its own context window: 4,096 tokens on a computer without a large graphics card. The
 * chat's instructions and tools alone are longer, and Ollama then cuts the start of the prompt off without an error, so
 * the model answers without having seen them. Its OpenAI-compatible address has no field for the window; its own
 * `/api/chat` does. So when the server's window is too small, the chat goes to `/api/chat` with a larger one. A window
 * the person chose (`num_ctx` in the model's Modelfile), a server that is large enough and an Ollama that does not tell
 * keep the OpenAI-compatible address, as before.
 *
 * The look-up is part of the call that needs it: loading the model has the call's first-byte limit, and look-up and
 * answer together have its total limit.
 */

/** The window asked for, in tokens, when the model has that much. */
export const OLLAMA_CHAT_CONTEXT_TOKENS = 32_768;

/** What a chat's first long request settled for a model: the window each request now asks for, or 0 for the server's own. */
const settledWindows = new Map<string, number>();

/** The window every request of this process asks for, 0 when the server's own stays, undefined until the first long request. */
export function settledOllamaWindow(baseUrl: string, model: string): number | undefined {
  return settledWindows.get(`${ollamaRoot(baseUrl)} ${model}`);
}

/** The models a chat has loaded now with the window it wants, although Ollama may already hold them with less. */
const loadingWindows = new Set<string>();

/** Whether {@link withOllamaContextWindow} waits for Ollama to load `model` with the window of the chat. */
export function isLoadingOllamaWindow(baseUrl: string, model: string): boolean {
  return loadingWindows.has(`${ollamaRoot(baseUrl)} ${model}`);
}

function ollamaRoot(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** About 2,000 tokens, half of the smallest window Ollama gives; it keeps no more of a prompt it cuts. */
const SHORT_REQUEST_CHARACTERS = 8_000;

/** The longest wait for an answer about the model or the server; both come from memory, so a server that answers is quick. */
const QUESTION_TIMEOUT_MS = 10_000;

const MAX_TIMER_MS = 2_147_483_647;

export interface OllamaContextOptions {
  readonly model: string;
  /** The server's OpenAI-compatible root, with or without `/v1`. */
  readonly baseUrl: string;
  /** The key a protected server asks for; `local` and blank, the stand-ins for no key, are not sent. */
  readonly apiKey?: string;
  readonly fetch?: typeof fetch;
  readonly totalTimeoutMs?: number /** The provider's idle limit; 0 turns it off. */;
  readonly timeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
}

/** `provider` for an Ollama model, moved to `/api/chat` on the first call when the server's own window is too small. */
export function withOllamaContextWindow(
  provider: ModelProvider,
  options: OllamaContextOptions,
): ModelProvider {
  const settings: OllamaContextOptions = Object.assign(Object.create(null), options);
  const { model, baseUrl, apiKey, ...rest } = settings;
  const root = ollamaRoot(baseUrl);
  if (/^https:\/\/(?:[^/]+\.)?ollama\.com(?:[:/]|$)/iu.test(root)) return provider;
  const key = apiKey === undefined || apiKey === "local" || apiKey === "" ? {} : { apiKey };
  const { firstByteMs } = resolveModelStreamStallLimits(rest, { local: true });
  // Without a limit from the caller or the environment there is none, as in the provider itself.
  const totalMs = Math.min(
    clientModelTotalTimeoutMs(rest.totalTimeoutMs, process.env, MAX_TIMER_MS),
    MAX_TIMER_MS,
  );
  let settled: ModelProvider | undefined;
  let looking: Promise<Settled> | undefined;
  const settle = ({ to, window }: Settled): void => {
    settled = to;
    settledWindows.set(`${root} ${model}`, window);
  };
  const route = async (request: ModelRequest): Promise<Route> => {
    const asBefore: Route = { to: provider, request, end: () => undefined };
    // `/api/chat` has no field that makes the model call a tool.
    if (
      request.toolChoice !== undefined &&
      request.toolChoice !== "auto" &&
      request.toolChoice !== "none"
    )
      return asBefore;
    if (settled !== undefined) return { ...asBefore, to: settled };
    // A short request fits every window, so a script that sends one is answered as before and nothing is asked.
    if (
      looking === undefined &&
      JSON.stringify([request.messages, request.tools]).length < SHORT_REQUEST_CHARACTERS
    )
      return asBefore;

    const total = abortAfter(
      totalMs,
      () =>
        new DOMException(
          `The operation was aborted due to timeout: the model call ran for ${totalMs} ms (totalTimeoutMs, the wall-clock limit). To let it run longer, pass a larger totalTimeoutMs, or 0 to turn this limit off.`,
          "TimeoutError",
        ),
    );
    const load = abortAfter(
      firstByteMs,
      () =>
        new ModelStreamStalledError({
          phase: "first-byte",
          afterMs: firstByteMs!,
          providerId: provider.id,
        }),
    );
    const signal =
      request.signal !== undefined ? AbortSignal.any([request.signal, total.signal]) : total.signal;
    const lookUpSignal = AbortSignal.any([signal, load.signal]);
    const limited: Route = {
      to: provider,
      request: carryProviderRequestMask(request, { ...request, signal }),
      end: total.end,
    };
    const asking = (looking ??= ollamaContextWindow(
      root,
      { model, ...key, ...rest },
      lookUpSignal,
      firstByteMs,
    ).then(
      (window) =>
        window === undefined
          ? { to: provider, window: 0 }
          : {
              to: createOllamaChatProvider({
                ...rest,
                ...key,
                id: provider.id,
                model,
                baseUrl: root,
                ...window,
              }),
              window: window.numCtx,
            },
      () => ({ to: provider, window: 0 }),
    ));
    loadingWindows.add(`${root} ${model}`);
    try {
      const found = await Promise.race([asking, aborted(lookUpSignal)]);
      if (looking === asking && !lookUpSignal.aborted) settle(found);
      return { ...limited, to: found.to };
    } catch {
      // A stopped turn cut the question short: ask again next time.
      if (request.signal?.aborted === true) {
        if (looking === asking) looking = undefined;
        return limited;
      }
      // The server did not get the model ready in time. The next try and later messages are sent as before.
      settle({ to: provider, window: 0 });
      total.end();
      throw lookUpSignal.reason;
    } finally {
      loadingWindows.delete(`${root} ${model}`);
      load.end();
    }
  };
  const wrapped = Object.create(provider) as ModelProvider;
  Object.defineProperty(wrapped, "generate", {
    value: async (asked: ModelRequest) => {
      const { to, request, end } = await route(asked);
      try {
        return await to.generate(request);
      } finally {
        end();
      }
    },
  });
  if (provider.stream !== undefined) {
    Object.defineProperty(wrapped, "stream", {
      value: async function* (asked: ModelRequest) {
        const { to, request, end } = await route(asked);
        try {
          yield* to.stream!(request);
        } finally {
          end();
        }
      },
    });
  }
  carryModelProviderDefaults(provider, wrapped);
  return keepInternalCallsOnGenerate(provider, wrapped);
}

/** Where the calls go from now on, and the window they ask for; 0 leaves it to the server. */
interface Settled {
  readonly to: ModelProvider;
  readonly window: number;
}

/** Where a call goes, the request to send there, and what to do when it has ended. */
interface Route {
  readonly to: ModelProvider;
  readonly request: ModelRequest;
  readonly end: () => void;
}

/** A signal that aborts with `reason()` after `ms`; never without a limit (undefined, or 0 or less). */
function abortAfter(
  ms: number | undefined,
  reason: () => unknown,
): { readonly signal: AbortSignal; readonly end: () => void } {
  const controller = new AbortController();
  if (ms === undefined || !(ms > 0)) return { signal: controller.signal, end: () => undefined };
  const timer = setTimeout(() => controller.abort(reason()), ms);
  timer.unref();
  return { signal: controller.signal, end: () => clearTimeout(timer) };
}

/** Rejects when `signal` aborts, also when the request that was given it does not notice. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/**
 * The window a chat asks for when Ollama holds the model with less, or undefined when the server's own window stays.
 * `shown` is Ollama's answer about the model (`/api/show`).
 */
export function wantedOllamaWindow(shown: Record<string, unknown>): number | undefined {
  // A model Ollama runs in its cloud has the window it has there.
  if (shown.remote_host !== undefined || shown.remote_model !== undefined) return undefined;
  // Without tools the chat's request is refused either way: the answer that says so need not wait for the model to load.
  if (Array.isArray(shown.capabilities) && !shown.capabilities.includes("tools")) return undefined;
  if (typeof shown.parameters === "string" && /^\s*num_ctx\s/mu.test(shown.parameters))
    return undefined;
  const longest = longestOllamaWindow(shown);
  return longest === undefined ? undefined : Math.min(OLLAMA_CHAT_CONTEXT_TOKENS, longest);
}

/** The most tokens the model itself can take, by Ollama's answer about it. */
export function longestOllamaWindow(shown: Record<string, unknown>): number | undefined {
  return tokens(
    Object.entries(record(shown.model_info) ?? {}).find(([key]) =>
      key.endsWith(".context_length"),
    )?.[1],
  );
}

/**
 * The window to ask for and whether the model sees pictures, or undefined to leave the choice to the server. It loads
 * the model, which the first message would do anyway, and makes the window smaller when the computer has no room for it.
 */
async function ollamaContextWindow(
  root: string,
  options: Omit<OllamaContextOptions, "baseUrl">,
  signal: AbortSignal,
  firstByteMs: number | undefined,
): Promise<{ readonly numCtx: number; readonly toolResultImages: boolean } | undefined> {
  const questionMs = Math.min(QUESTION_TIMEOUT_MS, Math.ceil((firstByteMs ?? Infinity) / 4));
  const headers =
    Object.hasOwn(options, "apiKey") && options.apiKey !== undefined
      ? { authorization: `Bearer ${options.apiKey}` }
      : {};
  const ask = async (
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> => {
    const response = await (options.fetch ?? fetch)(`${root}/api/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify({ model: options.model, ...body }) } : {}),
      signal:
        path === "generate" ? signal : AbortSignal.any([signal, AbortSignal.timeout(questionMs)]),
    });
    const answer: unknown = response.ok ? await response.json() : undefined;
    return record(answer);
  };
  const loadedWindow = async (): Promise<number | undefined> => {
    const models = (await ask("ps"))?.models;
    const row = (Array.isArray(models) ? models : [])
      .map(record)
      .find((entry) => entry?.name === options.model || entry?.name === `${options.model}:latest`);
    return tokens(row?.context_length);
  };

  const shown = await ask("show", {});
  const wanted = shown === undefined ? undefined : wantedOllamaWindow(shown);
  if (shown === undefined || wanted === undefined) return undefined;
  const toolResultImages =
    Array.isArray(shown.capabilities) && shown.capabilities.includes("vision");

  const already = await loadedWindow();
  // Another Omega may have asked for this window: a request without it would load the model again with the small one.
  if (already !== undefined && already >= wanted) return { numCtx: already, toolResultImages };
  if (already === undefined) await ask("generate", { stream: false });
  const own = already ?? (await loadedWindow());
  if (own === undefined || own >= wanted) return undefined;
  for (let size = wanted; size > own; size = Math.floor(size / 2)) {
    if ((await ask("generate", { stream: false, options: { num_ctx: size } })) !== undefined)
      return { numCtx: size, toolResultImages };
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
