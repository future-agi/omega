import {
  carryModelProviderDefaults,
  carryProviderRequestMask,
  DEFAULT_LOCAL_MODEL_FIRST_BYTE_TIMEOUT_MS,
  keepInternalCallsOnGenerate,
  ModelStreamStalledError,
  withModelDispatcher,
  type ModelProvider,
  type ModelRequest,
} from "@omega/core";
import { DEFAULT_CLIENT_MODEL_TOTAL_TIMEOUT_MS } from "../model-total-timeout.js";
import { noteLocalModelWait } from "./local-model-wait.js";
import { isLoadingOllamaWindow } from "./ollama-context.js";
import {
  isOwnServer,
  localServerHeaders,
  type ServedContextWindowOptions,
} from "./served-context-window.js";

/**
 * Time for a model on one's own computer. Loading it and reading the chat can take many minutes without a sign, and the
 * fixed limits (5 minutes of silence, 10 minutes in all) ended the call and sent it again, which starts the work again.
 * So a silent call is not cut while its server still answers questions. A limit the person set (the environment
 * variable, the config, the option) keeps its exact meaning, and with it nothing is asked for that part of the call.
 */

/** Silence before the server is asked for the first time, and between two questions. */
const FIRST_QUESTION_AFTER_MS = 10_000;
const QUESTION_EVERY_MS = 30_000;
const QUESTION_TIMEOUT_MS = 10_000;
/** A server that neither sends anything nor answers a question gets the time, and the one more try, a silent local call always had. */
const NO_LIFE_LIMIT_MS = DEFAULT_LOCAL_MODEL_FIRST_BYTE_TIMEOUT_MS;
/** A server that answers questions but whose model never says anything is not waited for without end. */
const SILENCE_LIMIT_MS = 3_600_000;

export interface LocalServerPatienceOptions extends Omit<ServedContextWindowOptions, "now"> {
  readonly totalTimeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
}

/** The limits and the fetch to build a local server's provider with: what the person set, and none in place of a default. */
export interface LocalServerCallOptions {
  readonly timeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly firstByteTimeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly fetch?: typeof fetch;
  /** It is Ollama, also at an address of its own: core sends it a system message where it stands (chat-message-order.ts). */
  readonly ollama?: true;
}

export function localServerCallOptions(
  options: LocalServerPatienceOptions,
): LocalServerCallOptions {
  const kind = options.vendor === "ollama" ? { ollama: true as const } : {};
  if (!isOwnServer(options)) return kind;
  const set = limitsSet(options);
  return {
    ...kind,
    timeoutMs: 0,
    ...(set.total ? {} : { totalTimeoutMs: 0 }),
    ...(set.firstByte ? {} : { firstByteTimeoutMs: 0 }),
    ...(set.idle ? {} : { streamIdleTimeoutMs: 0 }),
    fetch: options.fetch ?? withModelDispatcher(fetch, { idleTimeoutMs: 0 }),
  };
}

function limitsSet(options: LocalServerPatienceOptions): {
  readonly total: boolean;
  readonly firstByte: boolean;
  readonly idle: boolean;
} {
  const inEnv = (name: string): boolean => {
    const raw = process.env[name]?.trim();
    return raw !== undefined && raw !== "" && Number.isFinite(Number(raw)); // as core reads it
  };
  return {
    // The chat always passes a total: its own default is not a choice of the person.
    total:
      (options.totalTimeoutMs !== undefined &&
        options.totalTimeoutMs !== DEFAULT_CLIENT_MODEL_TOTAL_TIMEOUT_MS) ||
      inEnv("OMEGA_MODEL_TOTAL_TIMEOUT_MS"),
    firstByte:
      options.firstByteTimeoutMs !== undefined || inEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS"),
    idle: options.streamIdleTimeoutMs !== undefined || inEnv("OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS"),
  };
}

const patient = new WeakSet<ModelProvider>();

/** Whether {@link withLocalServerPatience} minds this provider's time, so that a host sets no limit of its own. */
export function isPatientLocalProvider(provider: ModelProvider | undefined): boolean {
  return provider !== undefined && patient.has(provider);
}

/** Says the same of `to`, a wrapper around `from`. */
export function carryLocalServerPatience(from: ModelProvider, to: ModelProvider): void {
  if (patient.has(from)) patient.add(to);
}

/** `provider` for a local server: a silent call goes on while the server shows life, and the wait is noted for the screen. */
export function withLocalServerPatience(
  provider: ModelProvider,
  options: LocalServerPatienceOptions,
): ModelProvider {
  if (!isOwnServer(options)) return provider;
  const set = limitsSet(options);
  const wrapped = Object.create(provider) as ModelProvider;
  Object.defineProperty(wrapped, "generate", {
    value: async (request: ModelRequest) => {
      // The provider keeps the first-byte limit on a stream only; here its total limit, or else the watch, ends the call.
      const limits = { ...set, firstByte: set.firstByte && set.total };
      const watch = watchLocalServer(provider.id, options, limits, request.signal);
      try {
        return await provider.generate(
          carryProviderRequestMask(request, { ...request, signal: watch.signal }),
        );
      } catch (error) {
        throw watch.ended() ?? error;
      } finally {
        watch.stop();
      }
    },
  });
  if (provider.stream !== undefined) {
    Object.defineProperty(wrapped, "stream", {
      value: async function* (request: ModelRequest) {
        const watch = watchLocalServer(provider.id, options, set, request.signal);
        try {
          for await (const event of provider.stream!(
            carryProviderRequestMask(request, { ...request, signal: watch.signal }),
          )) {
            watch.heard();
            yield event;
            watch.heard(); // the time the chat took with the event is not the server's silence
          }
        } catch (error) {
          throw watch.ended() ?? error;
        } finally {
          watch.stop();
        }
      },
    });
  }
  // Core reads what a provider declares (`keepsTurnHints`, its limits) as own fields only.
  for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(provider)))
    if (!Object.hasOwn(wrapped, key)) Object.defineProperty(wrapped, key, field);
  patient.add(wrapped);
  carryModelProviderDefaults(provider, wrapped);
  return keepInternalCallsOnGenerate(provider, wrapped);
}

interface LocalServerWatch {
  readonly signal: AbortSignal;
  /** The error that ended the call, when the watch did. */
  ended(): Error | undefined;
  heard(): void;
  stop(): void;
}

function watchLocalServer(
  providerId: string,
  options: LocalServerPatienceOptions,
  set: ReturnType<typeof limitsSet>,
  callerSignal: AbortSignal | undefined,
): LocalServerWatch {
  const controller = new AbortController();
  const signal =
    callerSignal !== undefined
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal;
  let started = false,
    stopped = false,
    heardAt = Date.now(),
    aliveAt = heardAt;
  let ended: Error | undefined;
  let endNote: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = (ms: number): void => {
    if (stopped) return;
    timer = setTimeout(() => void look(), ms);
    timer.unref();
  };
  const look = async (): Promise<void> => {
    if (Date.now() - heardAt < FIRST_QUESTION_AFTER_MS)
      return later(FIRST_QUESTION_AFTER_MS - (Date.now() - heardAt));
    const silentSince = heardAt;
    const doing = await askLocalServer(options, signal);
    if (stopped || signal.aborted) return;
    if (heardAt === silentSince) {
      if (doing !== undefined) aliveAt = Date.now();
      endNote?.();
      endNote =
        started || doing === undefined ? undefined : noteLocalModelWait(options.model, doing);
      if (started ? !set.idle : !set.firstByte) {
        const phase = started ? "idle" : "first-byte";
        if (Date.now() - aliveAt >= NO_LIFE_LIMIT_MS)
          ended = new ModelStreamStalledError({ phase, afterMs: NO_LIFE_LIMIT_MS, providerId });
        else if (Date.now() - heardAt >= SILENCE_LIMIT_MS) {
          // Final (core reads this mark): sent again, the same hour would pass once more.
          ended = Object.defineProperty(
            new ModelStreamStalledError({ phase, afterMs: SILENCE_LIMIT_MS, providerId }),
            "transportRetryFinal",
            { value: true },
          );
        }
      }
      if (ended !== undefined) return controller.abort(ended);
    }
    later(QUESTION_EVERY_MS);
  };
  later(FIRST_QUESTION_AFTER_MS);
  return {
    signal,
    ended: () => ended,
    heard: () => {
      started = true;
      heardAt = aliveAt = Date.now();
      endNote?.();
      endNote = undefined;
    },
    stop: () => {
      stopped = true;
      // With no transport limit left, a request that a set limit ended would stay open and keep the process running.
      controller.abort(new DOMException("The model call has ended.", "AbortError"));
      clearTimeout(timer);
      endNote?.();
    },
  };
}

/** What the server does, in the words of the busy line; undefined when it does not answer. Any HTTP answer is a sign of life. */
async function askLocalServer(
  options: LocalServerPatienceOptions,
  signal: AbortSignal,
): Promise<string | undefined> {
  const base = options.baseUrl.trim().replace(/\/+$/u, "");
  const ollama = options.vendor === "ollama";
  try {
    const response = await (options.fetch ?? fetch)(
      ollama ? `${base.replace(/\/v1$/u, "")}/api/ps` : `${base}/models`,
      {
        headers: localServerHeaders(options),
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(QUESTION_TIMEOUT_MS)]),
      },
    );
    const text = await response.text();
    if (response.status === 503) return LOADING; // llama.cpp, until the model is ready
    if (!ollama || !response.ok) return LOADING_OR_READING;
    const models: unknown = (JSON.parse(text) as { readonly models?: unknown } | null)?.models;
    const loaded = (Array.isArray(models) ? models : []).some(
      (row: { readonly name?: unknown } | null) =>
        row?.name === options.model || row?.name === `${options.model}:latest`,
    );
    // Ollama lists the model with the window it had while it loads it again with the one the chat asks for.
    return loaded && !isLoadingOllamaWindow(base, options.model) ? READING : LOADING;
  } catch {
    return undefined;
  }
}

const LOADING = "the server is loading the model";
const READING = "the local model is reading the chat";
const LOADING_OR_READING = "the local model is loading or reading the chat";
