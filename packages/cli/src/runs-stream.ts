// Reading one Studio run's event stream for `omega runs stream`: one concern. The token goes in a header (never the URL),
// a redirect is refused, and frames are parsed as the SSE spec reads them (id, event, multi-line data, comments). A
// dropped connection reconnects with `Last-Event-ID`, as the SDK's reader does (packages/sdk/src/remote/sse.ts): a
// connection that delivered anything starts the count again, and a few drops in a row with nothing delivered end the
// stream. The run stream ends at `studio.end`; `studio.error` ends it with an error. Each event is capped at 1 MiB.

import { LocalOnlyError } from "./local-only-rule.js"; import { localOnlyFetch } from "./same-host-fetch.js";

/** One SSE frame: `id` is undefined when the frame had none. */
export interface RunStreamFrame { readonly id: string | undefined; readonly event: string; readonly data: string }

export interface RunStreamOptions {
  readonly url: URL;
  readonly token: string;
  /** More request headers, such as the project credential (runs-project-auth.ts); the bearer and accept headers win over them. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  /** Stop after this many events. */
  readonly maxEvents: number;
  /** Called once per frame, in order; the next read waits for it (output backpressure), and a throw ends the stream. */
  readonly onFrame: (frame: RunStreamFrame) => void | Promise<void>;
  /** The error a refusal, a redirect, an oversize event, a `studio.error` frame or too many drops becomes. */
  readonly fail: (message: string, status?: number) => Error;
  readonly reconnectDelayMs?: number;
  readonly maxReconnects?: number;
  readonly idleTimeoutMs?: number;
}

/** `end`: the run's `studio.end` was read; `limit`: maxEvents were read; `aborted`: the signal fired (Ctrl-C). */
export type RunStreamOutcome = "end" | "limit" | "aborted";

const EVENT_CAP = 1048576;
/** The server's heartbeat is every 15 s; three missed heartbeats are a drop. */
const IDLE_MS = 45_000;
const RECONNECT_DELAY_MS = 500;
const MAX_RECONNECTS = 3;
/** A proxy's answers while the server behind it is briefly away: a drop on a reconnect, a refusal on the first connection. */
const SERVER_AWAY = new Set([502, 503, 504]);

/** A connection that ended, idled or failed before the run's end: the reader reconnects. */
class StreamDrop extends Error {}

/** Incremental SSE parser with a per-event byte cap; exported for its tests. */
export class FrameParser {
  /** The unterminated line's pieces, joined once when its end arrives: each chunk is scanned once. */
  private partial: string[] = [];
  private partialBytes = 0;
  /** The last chunk ended in `\r`: a `\n` starting the next one belongs to it. */
  private pendingCr = false;
  private id: string | undefined;
  private event = "";
  private data: string[] = [];
  private dataBytes = 0;
  private hasData = false;

  constructor(private readonly onFrame: (frame: RunStreamFrame) => void, private readonly onComment: () => void,
    private readonly oversize: () => Error) {}

  push(chunk: string): void {
    const breaks = /\r\n|\r|\n/g;
    let start = 0;
    if (this.pendingCr) { this.pendingCr = false; if (chunk.startsWith("\n")) start = 1; }
    breaks.lastIndex = start;
    for (let match = breaks.exec(chunk); match !== null; match = breaks.exec(chunk)) {
      const line = this.partial.join("") + chunk.substring(start, match.index);
      this.partial = []; this.partialBytes = 0;
      if (match[0] === "\r" && match.index === chunk.length - 1) this.pendingCr = true;
      start = match.index + match[0].length;
      this.line(line);
    }
    if (start < chunk.length) {
      const rest = chunk.substring(start);
      this.partial.push(rest); this.partialBytes += Buffer.byteLength(rest, "utf8");
      // An unterminated line counts against the cap as a finished one would (its `data:` name aside), so a server can
      // neither grow it without bound nor get a different answer by where the network splits it.
      if (this.dataBytes + Math.max(0, this.partialBytes - "data:".length) > EVENT_CAP + 1) throw this.oversize();
    }
  }

  private line(line: string): void {
    if (line === "") { this.dispatch(); return; }
    if (line.startsWith(":")) { this.onComment(); return; }
    const colon = line.indexOf(":");
    const name = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "data") {
      this.dataBytes += Buffer.byteLength(value, "utf8") + 1;
      if (this.dataBytes > EVENT_CAP + 1) throw this.oversize();
      this.data.push(value); this.hasData = true;
    } else if (name === "event") this.event = value;
    else if (name === "id" && !value.includes("\0")) this.id = value;
  }

  private dispatch(): void {
    const frame = this.hasData ? { id: this.id, event: this.event || "message", data: this.data.join("\n") } : undefined;
    this.id = undefined; this.event = ""; this.data = []; this.dataBytes = 0; this.hasData = false;
    if (frame !== undefined) this.onFrame(frame);
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const stop = (): void => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** Read the run's stream until its end, the event limit, an error or the signal. */
export async function readRunStream(options: RunStreamOptions): Promise<RunStreamOutcome> {
  const { signal } = options;
  const most = options.maxReconnects ?? MAX_RECONNECTS;
  let last: string | undefined, attempt = 0, connections = 0, count = 0;
  for (;;) {
    if (signal.aborted) return "aborted";
    const progress = { delivered: false };
    const reconnect = connections > 0;
    connections += 1;
    let outcome: RunStreamOutcome | undefined;
    try {
      outcome = await connection(reconnect, progress);
    } catch (error) {
      if (signal.aborted) return "aborted";
      if (!(error instanceof StreamDrop)) throw error;
    }
    if (outcome !== undefined) return outcome;
    if (signal.aborted) return "aborted";
    attempt = progress.delivered ? 1 : attempt + 1;
    if (attempt > most) {
      throw options.fail(`The run stream dropped ${attempt} times in a row without delivering anything; check the connection, then stream again.`);
    }
    await delay(options.reconnectDelayMs ?? RECONNECT_DELAY_MS, signal);
  }

  // One connection: an outcome when the stream finished, undefined when the server closed it before the run's end. A
  // drop, an idle spell, a failed read or (on a reconnect) a 502, 503 or 504 throws StreamDrop.
  async function connection(reconnect: boolean, progress: { delivered: boolean }): Promise<RunStreamOutcome | undefined> {
    const controller = new AbortController(), abort = (): void => { controller.abort(); };
    signal.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (): void => { clearTimeout(timer); timer = setTimeout(abort, options.idleTimeoutMs ?? IDLE_MS); };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      arm();
      let response: Response;
      try {
        response = await localOnlyFetch(fetch, "A remote Omega server")(options.url, {
          method: "GET", redirect: "manual", signal: controller.signal,
          headers: { ...options.headers, authorization: `Bearer ${options.token}`, accept: "text/event-stream", ...(last === undefined ? {} : { "last-event-id": last }) }
        });
      } catch (error) {
        if (error instanceof LocalOnlyError) throw options.fail(error.message);
        throw new StreamDrop();
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        if (reconnect && SERVER_AWAY.has(response.status)) throw new StreamDrop();
        throw options.fail(response.status >= 300 && response.status < 400 ? "Run stream redirects are refused."
          : `Run stream refused: the server answered HTTP ${response.status}.`, response.status);
      }
      if (response.body === null) throw new StreamDrop();
      reader = response.body.getReader();
      const decoder = new TextDecoder(), frames: RunStreamFrame[] = [];
      const parser = new FrameParser((frame) => { frames.push(frame); }, () => { progress.delivered = true; },
        () => options.fail("A run stream event exceeds 1 MiB; the stream was stopped."));
      for (;;) {
        arm();
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try { chunk = await reader.read(); } catch { throw new StreamDrop(); }
        parser.push(chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true }));
        for (let frame = frames.shift(); frame !== undefined; frame = frames.shift()) {
          progress.delivered = true;
          if (frame.id !== undefined) last = frame.id;
          count += 1;
          // Waiting for the output to drain is not the server idling.
          clearTimeout(timer);
          await options.onFrame(frame);
          if (signal.aborted) return "aborted";
          if (frame.event === "studio.error") throw options.fail("The server ended the run stream with an error; read the run (omega runs get) to see where it stopped.");
          if (frame.event === "studio.end") return "end";
          if (count >= options.maxEvents) return "limit";
        }
        if (chunk.done) return undefined;
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      controller.abort();
      void reader?.cancel().catch(() => undefined);
    }
  }
}
