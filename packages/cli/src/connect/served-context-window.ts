import { isHostedOllamaBaseUrl, isLocalModelBaseUrl, type ModelLimits } from "@omega/core";
import { ownField } from "../own-fields.js";
import { longestOllamaWindow, settledOllamaWindow, wantedOllamaWindow } from "./ollama-context.js";

/**
 * How many tokens a local model server really holds. The server is started with a window of its own, often far smaller
 * than the model's, and only it knows the number: llama.cpp and vLLM state it in `/v1/models`, Ollama in `/api/ps` once
 * the model is loaded, LM Studio in `/api/v0/models`. The status line and the shortening of a long chat measure against
 * the answer; without one they use the numbers they used before.
 *
 * On `--backend ollama` the chat itself has a model loaded again when Ollama holds it with too little (ollama-context.ts).
 * So until its first request has settled that, the answer is the window the chat will ask for, and then the one it got.
 */

/** The wait for all answers together. Nothing waits for them: a chat starts, and a message is sent, without. */
const QUESTIONS_TIMEOUT_MS = 2_000;
/** A server is asked again after this long, until it says that the model is loaded. */
const ASK_AGAIN_MS = 5_000;
/** And after this long once it has: a server started again may hold another window. */
const ASK_AGAIN_LOADED_MS = 60_000;
/** A server that never states a window is not asked for ever. */
const MOST_SILENT_ANSWERS = 3;

export interface ServedContextWindowOptions {
  readonly model: string;
  /** The server's OpenAI-compatible root, with or without `/v1`. */
  readonly baseUrl: string;
  /** `ollama` is a server of one's own under any name; another address counts as local by its host. */
  readonly vendor?: string;
  /** Sent to `baseUrl` only; `local` and blank, the stand-ins for no key, are not sent. */
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

interface ServedWindow {
  readonly tokens: number;
  /** False while the model is not loaded yet, or not as the chat will have it, and this is the window it will get. */
  readonly loaded: boolean;
}

/** The server is not ready to say: gone, still starting, or without the model in memory. */
const LATER = "later";

/** The question a limits object has on its way; resolves to whether the window changed. */
const questions = new WeakMap<object, Promise<boolean>>();

/** The question `limits` is waiting for, or undefined when there is none. It never rejects. */
export function servedContextWindowQuestion(
  limits: ModelLimits | undefined,
): Promise<boolean> | undefined {
  return limits === undefined ? undefined : questions.get(limits);
}

/**
 * The limits of a model on a local server: `known`, with the window the server states once it has. Reading the window
 * asks the server in the background. A window the person set (`source: "user"`) stays, and so does a hosted route.
 */
export function withServedContextWindow(
  known: ModelLimits | undefined,
  options: ServedContextWindowOptions,
): ModelLimits | undefined {
  if (known?.contextTokens?.source === "user" || !isOwnServer(options)) return known;
  const now = options.now ?? Date.now;
  const settled = (): number | undefined =>
    options.vendor === "ollama" ? settledOllamaWindow(options.baseUrl, options.model) : undefined;
  let served: ServedWindow | undefined,
    settledBefore: number | undefined,
    nextAt = 0,
    silent = 0;
  const windowTokens = (): number | undefined => settled() || served?.tokens;
  const limits = {};
  const ask = (): void => {
    const chat = settled();
    if (chat) return; // every request asks for this window
    if (questions.has(limits) || silent >= MOST_SILENT_ANSWERS) return;
    if (now() < nextAt && chat === settledBefore) return;
    settledBefore = chat;
    questions.set(
      limits,
      servedContextWindow(options)
        .then((answer) => {
          const before = windowTokens();
          // A server that is busy or gone for a moment keeps the number it gave.
          if (answer === undefined) silent += served === undefined ? 1 : 0;
          else if (answer !== LATER) served = answer;
          return windowTokens() !== before;
        })
        .finally(() => {
          nextAt = now() + (served?.loaded === true ? ASK_AGAIN_LOADED_MS : ASK_AGAIN_MS);
          questions.delete(limits);
        }),
    );
  };
  const read = <Key extends keyof ModelLimits>(key: Key, get: () => ModelLimits[Key]): void => {
    Object.defineProperty(limits, key, { enumerable: true, get });
  };
  read("contextTokens", () => {
    ask();
    const value = windowTokens();
    return value === undefined ? known?.contextTokens : { value, source: "probe" };
  });
  read("inputTokens", () => (windowTokens() === undefined ? known?.inputTokens : undefined));
  read("outputTokens", () => known?.outputTokens);
  read("requestBodyBytes", () => known?.requestBodyBytes);
  return limits;
}

/** Whether the model runs on a server of the person's own: only such a server is asked questions. */
export function isOwnServer({
  vendor,
  baseUrl,
}: Pick<ServedContextWindowOptions, "vendor" | "baseUrl">): boolean {
  return vendor === "ollama" ? !isHostedOllamaBaseUrl(baseUrl) : isLocalModelBaseUrl(baseUrl);
}

/** The headers of a question to the person's own server: its key when it has one ("local" stands for none), and its own headers. */
export function localServerHeaders(
  options: Pick<ServedContextWindowOptions, "apiKey" | "headers">,
): Record<string, string> {
  const key = ownField(options, "apiKey");
  return {
    accept: "application/json",
    ...(key !== undefined && key !== "" && key !== "local"
      ? { authorization: `Bearer ${key}` }
      : {}),
    ...options.headers,
  };
}

/** Ask each kind of server in its own way until one states a window. Never throws. */
async function servedContextWindow(
  options: ServedContextWindowOptions,
): Promise<ServedWindow | typeof LATER | undefined> {
  const base = options.baseUrl.trim().replace(/\/+$/u, "");
  const root = base.replace(/\/v1$/u, "");
  const signal = AbortSignal.timeout(QUESTIONS_TIMEOUT_MS);
  let ready = true;
  const ask = async (
    url: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> => {
    try {
      const response = await (options.fetch ?? fetch)(url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...localServerHeaders(options),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual", // the key goes to this server only
        signal,
      });
      if (response.status === 503) ready = false; // llama.cpp, until the model is loaded
      return response.ok ? record(await response.json().catch(() => undefined)) : undefined;
    } catch {
      ready = false;
      return undefined;
    }
  };
  const named = (value: unknown, field: string): Record<string, unknown> | undefined => {
    const rows = (Array.isArray(value) ? value : []).map(record);
    return rows.find(
      (row) => own(row, field) === options.model || own(row, field) === `${options.model}:latest`,
    );
  };

  const listed = options.vendor === "ollama" ? undefined : await ask(`${base}/models`); // Ollama's list has no window
  const rows = own(listed, "data");
  // llama.cpp answers with its one model whatever name it is asked for.
  const entry =
    named(rows, "id") ?? (Array.isArray(rows) && rows.length === 1 ? record(rows[0]) : undefined);
  const stated =
    tokens(own(record(own(entry, "meta")), "n_ctx")) ?? tokens(own(entry, "max_model_len"));
  if (stated !== undefined) return { tokens: stated, loaded: true };

  const running = await ask(`${root}/api/ps`);
  if (Array.isArray(own(running, "models"))) {
    const loaded = tokens(own(named(own(running, "models"), "name"), "context_length"));
    const undecided =
      options.vendor === "ollama" && settledOllamaWindow(base, options.model) === undefined;
    if (loaded !== undefined && !undecided) return { tokens: loaded, loaded: true };
    const shown = (await ask(`${root}/api/show`, { model: options.model })) ?? {};
    const wanted = undecided ? wantedOllamaWindow(shown) : undefined;
    if (wanted !== undefined && wanted > (loaded ?? 0)) return { tokens: wanted, loaded: false };
    if (loaded !== undefined) return { tokens: loaded, loaded: true };
    const longest = longestOllamaWindow(shown);
    // A model in Ollama's cloud is never loaded here.
    if (
      longest !== undefined &&
      (own(shown, "remote_host") ?? own(shown, "remote_model")) !== undefined
    )
      return { tokens: longest, loaded: true };
    const parameters = own(shown, "parameters");
    const chosen =
      typeof parameters === "string"
        ? /^\s*num_ctx\s+(\d+)\s*$/mu.exec(parameters)?.[1]
        : undefined;
    return chosen === undefined ? LATER : { tokens: Number(chosen), loaded: false };
  }

  if (options.vendor === "ollama") return ready ? undefined : LATER;

  const studio = named(own(await ask(`${root}/api/v0/models`), "data"), "id");
  if (studio !== undefined) {
    const loaded = tokens(own(studio, "loaded_context_length"));
    return loaded === undefined ? LATER : { tokens: loaded, loaded: true };
  }
  const props = tokens(
    own(record(own(await ask(`${root}/props`), "default_generation_settings")), "n_ctx"),
  );
  if (props !== undefined) return { tokens: props, loaded: true };
  return ready ? undefined : LATER;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function own(value: Record<string, unknown> | undefined, key: string): unknown {
  return value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
