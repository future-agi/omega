import { pathSegment } from "./path-segment.js";
/** Small, transport-neutral resilience layer for archive reads.
 * URL safety and egress approval remain the caller's responsibility.
 */
export type ArchiveFailureCode =
  "archive_temporarily_unavailable" | "no_archived_snapshot" | "archive_redirect";

export class ArchiveReadError extends Error {
  readonly code: ArchiveFailureCode;
  constructor(code: ArchiveFailureCode, message: string) {
    super(message);
    this.name = "ArchiveReadError";
    this.code = code;
  }
}

export interface ArchiveResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
  bytes?(): Promise<Uint8Array>;
}

type ArchiveFetch = (
  url: string,
  init?: { readonly signal?: AbortSignal; readonly headers?: Record<string, string> },
) => Promise<ArchiveResponse>;

type ArchiveRequestInit = {
  readonly signal?: AbortSignal;
  readonly headers?: Record<string, string>;
};

export interface ArchiveResilienceOptions {
  readonly fetch: ArchiveFetch;
  readonly maxConcurrentPerHost?: number;
  readonly minIntervalMs?: number;
  readonly retries?: number;
  readonly baseDelayMs?: number;
  readonly random?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly cacheTtlMs?: number;
  readonly maxCacheEntries?: number;
  readonly maxCacheBytes?: number;
}

interface HostState {
  active: number;
  /** The last reserved start time, updated synchronously when a slot is reserved. */
  lastStarted: number;
  queue: Array<() => void>;
}

interface CacheEntry {
  readonly payload: ArchivePayload;
  readonly size: number;
  readonly expiresAt: number;
}

interface ArchivePayload {
  readonly status: number;
  readonly statusText: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly bytes: Uint8Array;
}

interface InFlight {
  readonly controller: AbortController;
  readonly key: string;
  readonly promise: Promise<ArchivePayload>;
  subscribers: number;
  settled: boolean;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const transientStatus = (status: number): boolean => status === 429 || status >= 500;
const transientError = (error: unknown): boolean => {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code)
      : "";
  const message = error instanceof Error ? error.message : String(error);
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed/iu.test(
    `${code} ${message}`,
  );
};

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/**
 * A bounded per-host fetcher. Every caller has its own cancellation promise while the transport is
 * shared; the upstream request is aborted only when its final subscriber cancels.
 */
export function createArchiveResilientFetcher(options: ArchiveResilienceOptions): ArchiveFetch {
  const states = new Map<string, HostState>();
  const inFlight = new Map<string, InFlight>();
  const cache = new Map<string, CacheEntry>();
  let cacheBytes = 0;
  const maxConcurrent = Math.max(1, Math.floor(options.maxConcurrentPerHost ?? 2));
  const interval = Math.max(0, Math.floor(options.minIntervalMs ?? 100));
  const retries = Math.max(0, Math.min(5, Math.floor(options.retries ?? 3)));
  const baseDelay = Math.max(1, Math.floor(options.baseDelayMs ?? 100));
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const ttl = Math.max(1, Math.floor(options.cacheTtlMs ?? 5 * 60_000));
  const maxEntries = Math.max(1, Math.floor(options.maxCacheEntries ?? 32));
  const maxBytes = Math.max(1, Math.floor(options.maxCacheBytes ?? 32 * 1024 * 1024));

  const cacheSize = (payload: ArchivePayload): number | undefined => {
    const header = payload.headers.find(([name]) => name.toLowerCase() === "content-length")?.[1];
    if (header !== null && header !== undefined && /^\d+$/u.test(header.trim())) {
      const value = Number(header);
      if (Number.isSafeInteger(value)) return value;
    }
    // An unknown body size is not admitted: otherwise an 8 MiB response without a header could be
    // accounted as one byte and defeat the byte budget. Callers that want result caching expose the
    // bounded content length.
    return undefined;
  };

  const responseFromPayload = (payload: ArchivePayload): ArchiveResponse => {
    const body =
      payload.status === 204 || payload.status === 205 || payload.status === 304
        ? null
        : new Blob([new Uint8Array(payload.bytes)]);
    return new Response(body, {
      status: payload.status,
      statusText: payload.statusText,
      headers: payload.headers.map(([name, value]) => [name, value] as [string, string]),
    });
  };

  const getCached = (key: string): ArchiveResponse | undefined => {
    const entry = cache.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      cache.delete(key);
      cacheBytes -= entry.size;
      return undefined;
    }
    // Map insertion order is the LRU order.
    cache.delete(key);
    cache.set(key, entry);
    return responseFromPayload(entry.payload);
  };

  const putCached = (key: string, payload: ArchivePayload): void => {
    const size = cacheSize(payload);
    if (size === undefined || size > maxBytes) return;
    const old = cache.get(key);
    if (old !== undefined) {
      cache.delete(key);
      cacheBytes -= old.size;
    }
    while (cache.size >= maxEntries || cacheBytes + size > maxBytes) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const removed = cache.get(oldest)!;
      cache.delete(oldest);
      cacheBytes -= removed.size;
    }
    cache.set(key, { payload, size, expiresAt: Date.now() + ttl });
    cacheBytes += size;
  };

  /** Reserve both the concurrency slot and pacing timestamp before the first await. */
  const reserve = (host: string): Promise<() => void> => {
    const state = states.get(host) ?? {
      active: 0,
      lastStarted: Number.NEGATIVE_INFINITY,
      queue: [],
    };
    states.set(host, state);
    const start = (): Promise<() => void> => {
      const now = Date.now();
      const startsAt = Math.max(now, state.lastStarted + interval + (interval > 0 ? 2 : 0));
      state.lastStarted = startsAt;
      state.active += 1;
      const waitMs = Math.max(0, startsAt - now);
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        state.active -= 1;
        state.queue.shift()?.();
      };
      if (waitMs === 0) return Promise.resolve(release);
      return (async () => {
        await sleep(waitMs);
        // The default timer can wake slightly early on a coarse clock. Recheck the reserved
        // timestamp so the transport start itself never violates the spacing floor.
        if (options.sleep === undefined) {
          while (Date.now() < startsAt) await defaultSleep(startsAt - Date.now());
        }
        return release;
      })();
    };
    if (state.active < maxConcurrent) return start();
    return new Promise<() => void>((resolve) => {
      state.queue.push(() => {
        void start().then(resolve);
      });
    });
  };

  const bufferResponse = async (response: ArchiveResponse): Promise<ArchivePayload> => {
    const candidate = response as ArchiveResponse & {
      readonly arrayBuffer?: () => Promise<ArrayBuffer>;
      readonly statusText?: string;
    };
    const bytes =
      response.bytes !== undefined
        ? await response.bytes()
        : candidate.arrayBuffer !== undefined
          ? new Uint8Array(await candidate.arrayBuffer())
          : new TextEncoder().encode(await response.text());
    const headers: Array<readonly [string, string]> = [];
    const sourceHeaders = response.headers as
      | (ArchiveResponse["headers"] & {
          readonly entries?: () => Iterable<readonly [string, string]>;
        })
      | undefined;
    if (sourceHeaders?.entries !== undefined) {
      for (const [name, value] of sourceHeaders.entries()) headers.push([name, value]);
    } else {
      const contentLength = response.headers?.get("content-length");
      if (contentLength !== null && contentLength !== undefined)
        headers.push(["content-length", contentLength]);
    }
    if (!headers.some(([name]) => name.toLowerCase() === "content-length")) {
      headers.push(["content-length", String(bytes.byteLength)]);
    }
    return {
      status: response.status,
      statusText: candidate.statusText ?? "",
      headers,
      bytes: bytes.slice(),
    };
  };

  const execute = async (
    url: string,
    init: ArchiveRequestInit,
    controller: AbortController,
  ): Promise<ArchivePayload> => {
    const host = new URL(url).host;
    let attempt = 0;
    for (;;) {
      const release = await reserve(host);
      try {
        if (controller.signal.aborted) throw abortReason(controller.signal);
        const response = await options.fetch(url, { ...init, signal: controller.signal });
        const payload = await bufferResponse(response);
        if (controller.signal.aborted) throw abortReason(controller.signal);
        if (!transientStatus(payload.status)) {
          // Redirect responses are terminal and are intentionally not turned into temporary errors.
          if (payload.status < 300 || payload.status >= 400)
            putCached(`${url}\n${JSON.stringify(init.headers ?? {})}`, payload);
          return payload;
        }
        if (attempt >= retries) {
          throw new ArchiveReadError(
            "archive_temporarily_unavailable",
            `Archive temporarily unavailable (HTTP ${payload.status}).`,
          );
        }
      } catch (error) {
        if (controller.signal.aborted) throw abortReason(controller.signal);
        if (error instanceof ArchiveReadError && attempt >= retries) throw error;
        if (!transientError(error) || attempt >= retries) {
          if (error instanceof ArchiveReadError) throw error;
          throw new ArchiveReadError(
            "archive_temporarily_unavailable",
            `Archive temporarily unavailable: ${error instanceof Error ? error.message : String(error)}.`,
          );
        }
      } finally {
        release();
      }
      if (controller.signal.aborted) throw abortReason(controller.signal);
      const delay = Math.min(5_000, baseDelay * 2 ** attempt) + Math.floor(random() * baseDelay);
      attempt += 1;
      await sleep(delay);
      if (controller.signal.aborted) throw abortReason(controller.signal);
    }
  };

  const subscribe = (
    entry: InFlight,
    signal: AbortSignal | undefined,
  ): Promise<ArchiveResponse> => {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    entry.subscribers += 1;
    return new Promise<ArchiveResponse>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void): void => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        entry.subscribers -= 1;
        fn();
      };
      const onAbort = (): void => {
        finish(() => {
          reject(abortReason(signal!));
          if (entry.subscribers === 0 && !entry.settled) {
            entry.controller.abort(abortReason(signal!));
            if (inFlight.get(entry.key) === entry) inFlight.delete(entry.key);
          }
        });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.promise.then(
        (payload) => finish(() => resolve(responseFromPayload(payload))),
        (error) => finish(() => reject(error)),
      );
    });
  };

  return (url, init = {}) => {
    const signal = init.signal;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const key = `${url}\n${JSON.stringify(init.headers ?? {})}`;
    const cached = getCached(key);
    if (cached !== undefined) return Promise.resolve(cached);
    let entry = inFlight.get(key);
    if (entry === undefined) {
      const controller = new AbortController();
      const promise = execute(url, init, controller);
      const created: InFlight = { controller, key, promise, subscribers: 0, settled: false };
      entry = created;
      inFlight.set(key, created);
      promise
        .finally(() => {
          created.settled = true;
          if (inFlight.get(key) === created) inFlight.delete(key);
        })
        .catch(() => undefined);
    }
    return subscribe(entry, signal);
  };
}

export interface ArchiveSnapshot {
  readonly snapshotUrl: string;
  readonly capturedAt?: string;
}

/** Resolve the latest successful capture before the requested UTC day. */
export async function readArchiveSnapshot(
  targetUrl: string,
  asOfDate: string,
  request: (
    url: string,
    init?: { readonly signal?: AbortSignal; readonly headers?: Record<string, string> },
  ) => Promise<ArchiveResponse>,
  readText: (response: ArchiveResponse) => Promise<string> = (response) => response.text(),
): Promise<ArchiveSnapshot> {
  const day = /^\d{4}-\d{2}-\d{2}$/u.test(asOfDate) ? asOfDate.replaceAll("-", "") : "";
  if (day.length === 0)
    throw new ArchiveReadError(
      "no_archived_snapshot",
      "No archived snapshot: asOfDate must be YYYY-MM-DD.",
    );
  const query = new URLSearchParams({
    url: targetUrl,
    output: "json",
    filter: "statuscode:200",
    to: `${day}235959`,
    fl: "timestamp,original",
    limit: "-1",
  });
  const response = await request(`https://web.archive.org/cdx/search/cdx?${query}`);
  if (response.status === 404)
    throw new ArchiveReadError("no_archived_snapshot", "No archived snapshot was found.");
  if (response.status >= 300 && response.status < 400) {
    throw new ArchiveReadError(
      "archive_redirect",
      `Archive index redirected (HTTP ${response.status}); no snapshot was read.`,
    );
  }
  if (!response.ok)
    throw new ArchiveReadError(
      "archive_temporarily_unavailable",
      `Archive temporarily unavailable (HTTP ${response.status}).`,
    );
  let rows: unknown;
  try {
    rows = JSON.parse(await readText(response));
  } catch {
    throw new ArchiveReadError(
      "archive_temporarily_unavailable",
      "Archive returned an unreadable index.",
    );
  }
  if (!Array.isArray(rows) || rows.length < 2)
    throw new ArchiveReadError("no_archived_snapshot", "No archived snapshot was found.");
  const candidates = rows
    .slice(1)
    .filter(
      (row): row is unknown[] =>
        Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "string",
    );
  if (candidates.length === 0)
    throw new ArchiveReadError("no_archived_snapshot", "No archived snapshot was found.");
  const row = candidates.reduce((latest, candidate) =>
    String(candidate[0]) > String(latest[0]) ? candidate : latest,
  );
  return {
    snapshotUrl: `https://web.archive.org/web/${pathSegment(row[0] as string, "archive capture timestamp")}id_/${pathSegment(row[1] as string, "archive original URL")}`,
    capturedAt: row[0] as string,
  };
}
