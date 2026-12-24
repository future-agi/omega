// Reading a deployed agent's event streams: one concern. EventSource cannot send an Authorization header, so streams
// are read with fetch: the token goes in a header, never in the URL, and a redirect is refused, never followed. The
// parser reads frames as the SSE spec does
// (id, event, multi-line data, comments). The reader yields each frame as a part, remembers the last id, and on a
// dropped connection reconnects with `Last-Event-ID`, so it reads exactly what it had not seen. A connection that
// sends nothing, not even the server's heartbeat comment, for three heartbeats is taken for dropped. A connection that
// delivered anything starts the reconnect count again, so an open stream outlives any number of recovered drops.
//
// A run stream ends after its `studio.end` frame, and a `studio.error` frame ends it with an error (the server stops
// it there). A thread stream sends both once per run and stays open, so it yields them and goes on until closed.
//
// The rules and numbers are the protocol reader's (packages/studio-protocol/src/client/sse.ts).

import type { JsonValue } from "@omega/core";
import { isRedirectAnswer, RemoteAgentError } from "./errors.js";
import type { RemoteEventStream, RemoteFetch, RemoteStreamConnectedInfo, RemoteStreamPart, RemoteStreamReconnectInfo } from "./types.js";

/** How often an agent server sends a heartbeat comment on an open stream. */
const HEARTBEAT_MS = 15_000;
/** How long the reader waits for any byte (a frame or a heartbeat) before it drops the connection: three heartbeats. */
const IDLE_MS = 3 * HEARTBEAT_MS;
const RECONNECT_DELAY_MS = 500;
const MAX_RECONNECTS = 10;
/**
 * Statuses a proxy answers while the server behind it is away for a moment, as during a redeploy or a restart. On a
 * reconnect they are a drop, which counts against the reconnect budget; on a stream's first connection they are a
 * refusal, as any other status.
 */
const SERVER_AWAY: ReadonlySet<number> = new Set([502, 503, 504]);

export interface RemoteSseFrame {
  /** The frame's `id:`, or undefined when it had none. */
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
}

/** Incremental SSE parser: feed it text chunks as they arrive. */
export class RemoteSseParser {
  private buffer = "";
  private skipLeadingLF = false;
  private id: string | undefined;
  private event = "";
  private data: string[] = [];
  private hasData = false;

  constructor(private readonly onFrame: (frame: RemoteSseFrame) => void, private readonly onComment?: (text: string) => void) {}

  push(chunk: string): void {
    if (chunk === "") return;
    // CR ends the line immediately. Only a following LF belongs to the same terminator.
    this.buffer += this.skipLeadingLF && chunk.startsWith("\n") ? chunk.slice(1) : chunk;
    this.skipLeadingLF = false;
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (match === null) return;
      this.skipLeadingLF = match[0] === "\r" && match.index === this.buffer.length - 1;
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.line(line);
    }
  }

  private line(line: string): void {
    if (line === "") { this.dispatch(); return; }
    if (line.startsWith(":")) { this.onComment?.(line.slice(1).trimStart()); return; }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") { this.data.push(value); this.hasData = true; }
    else if (field === "event") this.event = value;
    else if (field === "id" && !value.includes("\0")) this.id = value;
  }

  private dispatch(): void {
    const frame = this.hasData ? { id: this.id, event: this.event || "message", data: this.data.join("\n") } : undefined;
    this.id = undefined;
    this.event = "";
    this.data = [];
    this.hasData = false;
    if (frame !== undefined) this.onFrame(frame);
  }
}

export interface RemoteEventStreamSettings {
  readonly url: string;
  /** The path, for messages (never the URL, which is the caller's). */
  readonly path: string;
  /** The headers every connection sends (the Authorization header); a function, so the stream holds no token. */
  readonly headers: () => Record<string, string>;
  readonly fetch: RemoteFetch;
  /** Gives the init each connection is sent with; a failure fails the stream, and is not retried. */
  readonly prepare?: ((url: string, init: RequestInit) => Promise<RequestInit>) | undefined;
  /** `run`: ends at `studio.end`, fails at `studio.error`. `thread`: yields both and stays open. */
  readonly kind: "run" | "thread";
  readonly lastEventId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly reconnectDelayMs?: number | undefined;
  readonly maxReconnects?: number | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly onConnected?: ((info: RemoteStreamConnectedInfo) => void | Promise<void>) | undefined;
  readonly onReconnect?: ((info: RemoteStreamReconnectInfo) => void) | undefined;
  /** Whether to yield a part; a part left out still moves the resume id and still ends a run stream. */
  readonly keep?: ((part: RemoteStreamPart) => boolean) | undefined;
  /**
   * The error a refused connection (a status other than 2xx) becomes; it is not retried. A 502, 503 or 504 on a
   * reconnect is not a refusal but a drop.
   */
  readonly refused: (status: number, body: string) => RemoteAgentError;
  /** The error a redirect becomes (the stream never follows one); it is not retried. */
  readonly redirected: (status: number) => RemoteAgentError;
  /** Masks the token out of text. */
  readonly mask: (text: string) => string;
}

export function openRemoteEventStream(settings: RemoteEventStreamSettings): RemoteEventStream {
  return new EventStream(settings);
}

/** A connection that ended, idled or failed before the stream's end: the reader reconnects. */
class StreamDrop extends Error {}

interface Progress {
  /** The connection delivered a frame or a heartbeat. */
  delivered: boolean;
  /** The run stream's end frame was read. */
  ended: boolean;
}

class EventStream implements RemoteEventStream {
  private readonly controller = new AbortController();
  private last: string | undefined;
  private opened = false;
  private readonly forward = (): void => { this.controller.abort(); };

  constructor(private readonly settings: RemoteEventStreamSettings) {
    this.last = settings.lastEventId;
    if (settings.signal?.aborted === true) this.controller.abort();
    else settings.signal?.addEventListener("abort", this.forward, { once: true });
  }

  lastEventId(): string | undefined { return this.last; }

  close(): void { this.controller.abort(); }

  [Symbol.asyncIterator](): AsyncIterator<RemoteStreamPart> {
    if (this.opened) {
      throw new RemoteAgentError(null, "invalid_request", "This stream was read already, and a stream can be read once. Open it again, with lastEventId to resume.");
    }
    this.opened = true;
    return this.read();
  }

  private async *read(): AsyncGenerator<RemoteStreamPart, void, undefined> {
    const signal = this.controller.signal;
    const delayMs = this.settings.reconnectDelayMs ?? RECONNECT_DELAY_MS;
    const most = this.settings.maxReconnects ?? MAX_RECONNECTS;
    let attempt = 0;
    let connections = 0;
    try {
      for (;;) {
        if (signal.aborted) return;
        const progress: Progress = { delivered: false, ended: false };
        const reconnect = connections > 0;
        connections += 1;
        let cause: unknown;
        try {
          yield* this.connection(progress, reconnect, attempt);
        } catch (error) {
          if (signal.aborted) return;
          if (!(error instanceof StreamDrop)) throw error;
          cause = error;
        }
        if (progress.ended || signal.aborted) return;
        attempt = progress.delivered ? 1 : attempt + 1;
        if (attempt > most) {
          throw new RemoteAgentError(null, "stream_dropped",
            `The stream ${this.settings.path} dropped ${attempt} times in a row without delivering anything. ` +
              "Check the network and the agent server, then open the stream again with lastEventId to resume.",
            { lastEventId: this.last ?? null });
        }
        try {
          this.settings.onReconnect?.({ attempt, cause, delayMs, ...(this.last === undefined ? {} : { lastEventId: this.last }) });
        } catch (error) {
          throw this.callbackFailed("onReconnect", error);
        }
        await delay(delayMs, signal);
      }
    } finally {
      this.settings.signal?.removeEventListener("abort", this.forward);
    }
  }

  // One connection: the parts it delivers, then a normal return (the server closed it, or the run's end was read). A
  // drop, an idle spell, a failed read or (on a reconnect) a proxy's 502, 503 or 504 throws StreamDrop; a refusal, a
  // redirect and a run's `studio.error` throw RemoteAgentError.
  private async *connection(progress: Progress, reconnect: boolean, attempt: number): AsyncGenerator<RemoteStreamPart, void, undefined> {
    const { settings } = this;
    const idleMs = settings.idleTimeoutMs ?? IDLE_MS;
    const connection = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const drop = (): void => {
      connection.abort();
      void reader?.cancel().catch(() => undefined);
    };
    this.controller.signal.addEventListener("abort", drop, { once: true });
    const dropped = new Promise<never>((_resolve, reject) => {
      connection.signal.addEventListener("abort", () => { reject(new StreamDrop("The connection was dropped.")); }, { once: true });
    });
    dropped.catch(() => undefined);
    // Each wait on the server (its answer, then each read) lasts at most idleMs; a dropped connection ends it at once,
    // whether or not the fetch honours the abort.
    const watched = <T>(work: Promise<T>): Promise<T> => {
      const raced = Promise.race([work, dropped]);
      if (idleMs <= 0) return raced;
      const timer = setTimeout(drop, idleMs);
      return raced.finally(() => { clearTimeout(timer); });
    };
    try {
      const headers: Record<string, string> = { ...settings.headers(), accept: "text/event-stream" };
      if (this.last !== undefined) headers["last-event-id"] = this.last;
      const prepared: RequestInit = {
        method: "GET", headers, credentials: "omit", cache: "no-store", redirect: "manual", signal: connection.signal
      };
      // The hook is inside the idle watchdog: a hook that does not answer ends the connection like a silent server.
      const init = settings.prepare === undefined ? prepared : await watched(settings.prepare(settings.url, prepared));
      let response: Response;
      try {
        response = await watched(settings.fetch(settings.url, init));
      } catch (error) {
        throw error instanceof StreamDrop ? error : new StreamDrop(error instanceof Error ? error.message : String(error));
      }
      if (isRedirectAnswer(response)) throw settings.redirected(response.status);
      if (reconnect && SERVER_AWAY.has(response.status)) throw new StreamDrop(`The stream answered ${response.status} while reconnecting.`);
      if (!response.ok) throw settings.refused(response.status, await watched(response.text()).catch(() => ""));
      if (response.body === null) throw new StreamDrop("The stream answered with no body.");
      reader = response.body.getReader();
      if (connection.signal.aborted) throw new StreamDrop("The connection was dropped.");
      // Raced with the drop, so close() or the caller's signal ends a callback that does not settle.
      if (settings.onConnected !== undefined) {
        try {
          await Promise.race([Promise.resolve(settings.onConnected({ kind: reconnect ? "reconnected" : "initial", attempt })), dropped]);
        } catch (error) {
          throw error instanceof StreamDrop ? error : this.callbackFailed("onConnected", error);
        }
      }
      if (connection.signal.aborted) throw new StreamDrop("The connection was dropped.");
      const decoder = new TextDecoder();
      const frames: RemoteSseFrame[] = [];
      const parser = new RemoteSseParser((frame) => { frames.push(frame); }, () => { progress.delivered = true; });
      for (let finished = false; !finished;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await watched(reader.read()); }
        catch (error) { throw error instanceof StreamDrop ? error : new StreamDrop(error instanceof Error ? error.message : String(error)); }
        if (chunk.done) { finished = true; parser.push(decoder.decode()); }
        else parser.push(decoder.decode(chunk.value, { stream: true }));
        for (let frame = frames.shift(); frame !== undefined; frame = frames.shift()) {
          progress.delivered = true;
          if (frame.id !== undefined) this.last = frame.id;
          if (settings.kind === "run" && frame.event === "studio.error") throw this.failed(frame);
          const part = partOf(frame);
          if (settings.keep === undefined || settings.keep(part)) yield part;
          if (settings.kind === "run" && frame.event === "studio.end") { progress.ended = true; return; }
        }
      }
    } finally {
      this.controller.signal.removeEventListener("abort", drop);
      connection.abort();
      void reader?.cancel().catch(() => undefined);
    }
  }

  // A callback of the caller's that threw: the stream ends with this error, and the callback's own error is its cause.
  private callbackFailed(callback: string, error: unknown): RemoteAgentError {
    const reason = error instanceof Error ? error.message : String(error);
    return new RemoteAgentError(null, "callback_failed", this.settings.mask(
      `The ${callback} callback of the stream ${this.settings.path} failed (${reason}), which ended the stream. ` +
        "Open the stream again with lastEventId to resume."
    ), undefined, { cause: error });
  }

  private failed(frame: RemoteSseFrame): RemoteAgentError {
    let reason = "";
    try {
      const data = JSON.parse(frame.data) as { readonly error?: unknown } | null;
      if (data !== null && typeof data.error === "string") reason = data.error;
    } catch { /* data that is not JSON names no reason */ }
    return new RemoteAgentError(null, "stream_failed", this.settings.mask(
      `The agent server ended the stream ${this.settings.path} with an error${reason === "" ? "" : `: ${reason}`}. ` +
        "Read the run (runs.get) to see where it stopped."
    ));
  }
}

function partOf(frame: RemoteSseFrame): RemoteStreamPart {
  let data: JsonValue;
  try { data = JSON.parse(frame.data) as JsonValue; } catch { data = frame.data; }
  return { event: frame.event, id: frame.id, data };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = (): void => { clearTimeout(timer); resolve(); };
    signal.addEventListener("abort", stop, { once: true });
  });
}
