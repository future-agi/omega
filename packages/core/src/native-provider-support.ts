/**
 * native-provider-support.ts — the small pieces every native-protocol provider needs (Cohere v2 chat,
 * Ollama's `/api/chat`, IBM watsonx.ai chat, SAP AI Core orchestration): a per-request deadline, tool
 * names a vendor accepts and the map back to Omega's names, tool-call arguments as a JSON object, the
 * framing allowance a hard spend budget adds, the HTTP error every provider throws, a cache for an
 * exchanged access token, and a reader for newline-delimited JSON.
 *
 * They follow the private helpers of the same purpose in `models.ts` (`requestSignal`,
 * `chatCompletionsToolNameMaps`, `providerFramingAllowance`), so a native provider
 * behaves like the built-in ones: the same 300,000 ms default deadline, the same tool-name rule, and
 * the same `Model provider <id> failed: <status> <body>` error.
 */
import { toolWireNameMaps, type AliasRules } from "./tool-wire-aliases.js";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import { DEFAULT_MODEL_REQUEST_TIMEOUT_MS } from "./models.js";
import type { JsonObject, ModelRequest } from "./types.js";

/**
 * The caller's abort signal joined with a deadline of `timeoutMs` (300,000 ms when absent). A value of
 * 0 or less sets no deadline.
 */
export function nativeRequestSignal(callerSignal: AbortSignal | undefined, timeoutMs: number | undefined): AbortSignal | undefined {
  const effective = timeoutMs ?? DEFAULT_MODEL_REQUEST_TIMEOUT_MS;
  const timeout = Number.isFinite(effective) && effective > 0 ? AbortSignal.timeout(effective) : undefined;
  if (callerSignal !== undefined && timeout !== undefined) return AbortSignal.any([callerSignal, timeout]);
  return callerSignal ?? timeout;
}

export { nativeFramingAllowance } from "./provider-framing.js";

/** `maxOutputTokens` as sent on the wire; throws for a value that is not a positive safe integer. */
export function nativeOutputTokenCap(value: number, providerId: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`Model provider ${providerId} maxOutputTokens must be a positive safe integer.`);
  }
  return value;
}

/** A tool name with every character other than letters, digits, `_` and `-` replaced by `_`. */
export function sanitizeNativeToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "tool";
}

/** Tool names as sent (`forward`) and back to Omega's names (`reverse`); two names that clean to one get `_2`, `_3`... */
export interface NativeToolNames {
  readonly forward: ReadonlyMap<string, string>;
  readonly reverse: ReadonlyMap<string, string>;
}

export const nativeToolAliasRules: AliasRules = { sanitize: sanitizeNativeToolName, suffix: (base, index) => `${base}_${index}` };

/** Collision-safe tool-name maps for a native chat route. */
export function nativeToolNames(tools: ReadonlyArray<{ readonly name: string }> | undefined, route: string, commit = false): NativeToolNames {
  return toolWireNameMaps(route, tools, nativeToolAliasRules, commit);
}

/** The name a tool is sent under: the request's map, else the cleaned name (a replayed call to a tool no longer offered). */
export function sentToolName(names: NativeToolNames, name: string): string {
  return names.forward.get(name) ?? sanitizeNativeToolName(name);
}

/** Omega's name for a tool name the vendor returned. */
export function omegaToolName(names: NativeToolNames, returned: string): string {
  return names.reverse.get(returned) ?? returned;
}

export { toolCallArguments } from "./tool-call-arguments.js";

/** True for a plain JSON object (not an array, not null). */
export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A non-negative safe integer from a usage field, or undefined. */
export function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The error a native provider throws for a non-2xx answer; `status` lets `isTransientModelError` read it. */
export function nativeHttpError(providerId: string, response: Response): Promise<Error> {
  return modelProviderHttpError(providerId, response);
}

/** A cached access token: `get` returns a valid one, minting it when needed; `invalidate` forgets it. */
export interface CachedAccessToken {
  get(signal?: AbortSignal): Promise<string>;
  invalidate(): void;
}

/** What one token exchange returns: the token, and its lifetime in seconds (0 or less when unknown). */
export interface MintedAccessToken {
  readonly token: string;
  readonly expiresInSeconds: number;
}

const ACCESS_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Caches the token `mint` returns until five minutes before it expires, and runs one exchange at a
 * time when several calls need a token at once. A token with no known lifetime is minted again on the
 * next call. A failed exchange is not cached.
 *
 * The exchange is shared, so it runs under its own deadline only (`mint` takes no caller's signal):
 * one caller's abort must not fail the others waiting on it. Each caller stops waiting when its own
 * signal fires; an exchange every caller left still finishes and is cached for the next call.
 */
export function createCachedAccessToken(mint: () => Promise<MintedAccessToken>, now: () => number = Date.now): CachedAccessToken {
  let cached: { readonly token: string; readonly expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  return {
    async get(signal) {
      if (cached !== undefined && cached.expiresAt - ACCESS_TOKEN_REFRESH_MARGIN_MS > now()) return cached.token;
      signal?.throwIfAborted();
      pending ??= mint()
        .then(({ token, expiresInSeconds }) => {
          cached = { token, expiresAt: now() + (expiresInSeconds > 0 ? expiresInSeconds * 1000 : 0) };
          return token;
        })
        .finally(() => {
          pending = undefined;
        });
      return untilAborted(pending, signal);
    },
    invalidate() {
      cached = undefined;
    }
  };
}

/**
 * `work`'s outcome, or a rejection with `signal`'s reason as soon as `signal` fires. `work` itself goes
 * on: it may be shared with callers that did not abort.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

/** Merges `extra` over `base`, keeping the header names as given. */
export function mergeHeaders(base: Record<string, string>, extra: Record<string, string> | undefined): Record<string, string> {
  return extra === undefined ? base : { ...base, ...extra };
}

/**
 * Yields each line of a newline-delimited JSON body as an object. A line that is not a JSON object
 * throws; a last line that the end of the stream cuts is left out. When `signal` fires, the read stops and the stream is cancelled.
 */
export async function* readJsonLines(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncIterable<JsonObject> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  try {
    while (true) {
      const { done, value } = await readChunk(reader, signal);
      if (done) {
        finished = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== "") yield parseJsonLine(line);
        newline = buffer.indexOf("\n");
      }
    }
    const rest = (buffer + decoder.decode()).trim();
    if (rest !== "" && !isCutStreamEvent(rest)) yield parseJsonLine(rest);
  } finally {
    if (!finished) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function parseJsonLine(line: string): JsonObject {
  const parsed = parseModelJson(line);
  if (!isJsonObject(parsed)) throw new Error("Expected each streamed line to be a JSON object.");
  return parsed;
}

async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal | undefined
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal === undefined) return reader.read();
  if (signal.aborted) throw abortError(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void reader.cancel(signal.reason).catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" ? reason : "Model provider stream aborted.");
}

// Imported last (imports are hoisted) so the line numbers above stay put.
import { parseModelJson } from "./sent-key-mask.js";

// At the end so that no line above it moves (the docs cite this file by line number).
import { isCutStreamEvent } from "./model-stream-integrity.js";
