// One Server-Sent Events response: one concern. It writes frames with string ids (`seq` on a run stream,
// `runId:seq` on a thread stream), comment heartbeats so idle connections and proxies stay open, one blank line just
// after the last frame of a burst (so WebKit hands the page that frame now: STUDIO_SSE_NUDGE_MS), and bounds
// what a slow reader may leave queued (a stream's opening frames, such as the change stream's whole-project
// snapshot or a run's stored events, never count: only what is sent after them does). The response it writes to is
// the reply's stream, so every frame passes the env-value redactor. Open writers are tracked so a closing server ends
// them promptly.

import type { ServerResponse } from "node:http";
import type { JsonValue } from "@omega/core";
import { STUDIO_HEARTBEAT_MS } from "@omega/studio-protocol";

const MAX_QUEUED_BYTES = 1_000_000;
/** The protocol's heartbeat: the client reader drops a connection that sent nothing for three of them. */
export const DEFAULT_HEARTBEAT_MS = STUDIO_HEARTBEAT_MS;
/**
 * How long after a frame the writer sends one blank line. WebKit's fetch reader (measured on Playwright's Linux WebKit,
 * lane S2-GRAPH) hands a page the first 128 bytes of an HTTP chunk at once and the rest only when the next bytes
 * arrive, so a frame followed by a quiet spell reached the page only with the next frame: a step that runs for a minute
 * showed as running only once it had ended. A blank line after a whole frame is no event (the SSE spec dispatches
 * nothing for an empty data buffer) and no comment (so never a heartbeat), but it is the next arrival.
 */
export const STUDIO_SSE_NUDGE_MS = 20;

/** The writers a server has open, ended together when it closes. */
export class StudioOpenStreams {
  private readonly writers = new Set<StudioSseWriter>();
  private closing = false;

  add(writer: StudioSseWriter): boolean {
    if (this.closing) return false;
    this.writers.add(writer);
    return true;
  }

  delete(writer: StudioSseWriter): void { this.writers.delete(writer); }

  closeAll(): void {
    this.closing = true;
    for (const writer of [...this.writers]) writer.end();
  }
}

export class StudioSseWriter {
  private timer: ReturnType<typeof setInterval> | undefined;
  private nudge: ReturnType<typeof setTimeout> | undefined;
  private ended = false;
  /** Bytes written after the last opening frame. The queue is first in, first out, so opening frames are still in it while it is longer than this. */
  private sinceOpening = 0;
  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly res: ServerResponse, private readonly heartbeatMs: number, private readonly open: StudioOpenStreams) {}

  get closed(): boolean { return this.ended || this.res.destroyed || this.res.writableEnded; }

  /** Sends the headers; false when the server is closing (the response is then ended). */
  start(): boolean {
    if (this.closed) return false;
    this.res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-store", connection: "keep-alive", "x-accel-buffering": "no"
    });
    this.res.flushHeaders();
    if (!this.open.add(this)) { this.end(); return false; }
    this.res.once("close", () => this.end());
    if (this.heartbeatMs > 0) {
      this.timer = setInterval(() => this.comment(`hb ${new Date().toISOString()}`), this.heartbeatMs);
      this.timer.unref();
    }
    return true;
  }

  /** Runs `cleanup` when the stream ends, for whatever reason. */
  onEnd(cleanup: () => void): void {
    if (this.ended) cleanup(); else this.cleanups.push(cleanup);
  }

  event(id: string | undefined, kind: string, data: JsonValue): void {
    const name = /^[A-Za-z0-9._-]+$/.test(kind) ? kind : "workflow.event";
    this.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    this.nudgeSoon();
  }

  comment(text: string): void { this.write(`: ${text.replace(/[\r\n]/g, " ")}\n\n`); }

  /**
   * Several events in one write, so they reach the client as one HTTP chunk: WebKit hands a stream reader only
   * the first chunk of a burst that arrives together, and the rest only when more data comes (the next heartbeat).
   */
  events(
    frames: ReadonlyArray<{ readonly id: string | undefined; readonly kind: string; readonly data: JsonValue }>, options: { readonly opening?: boolean } = {}
  ): void {
    if (frames.length === 0) return;
    const text = frames.map(({ id, kind, data }) => {
      const name = /^[A-Za-z0-9._-]+$/.test(kind) ? kind : "workflow.event";
      return `${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    }).join("");
    this.write(text, options.opening === true);
    this.nudgeSoon();
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    if (this.nudge !== undefined) clearTimeout(this.nudge);
    this.open.delete(this);
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    if (!this.res.destroyed && !this.res.writableEnded) this.res.end();
  }

  /** One blank line STUDIO_SSE_NUDGE_MS after the last frame written (a burst of frames gets one). */
  private nudgeSoon(): void {
    if (this.closed) return;
    if (this.nudge !== undefined) clearTimeout(this.nudge);
    this.nudge = setTimeout(() => { this.nudge = undefined; this.write("\n"); }, STUDIO_SSE_NUDGE_MS);
    this.nudge.unref();
  }

  private write(frame: string, opening = false): void {
    if (this.closed) return;
    if (opening) this.sinceOpening = 0;
    else {
      const bytes = Buffer.byteLength(frame);
      // A reader that falls this far behind is dropped; it reconnects with Last-Event-ID (or a fresh snapshot) and loses nothing.
      // The opening it still reads is not lag: dropped for that, it would ask for the same opening again, and be dropped again.
      if (Math.min(this.res.writableLength, this.sinceOpening) + bytes > MAX_QUEUED_BYTES) { this.res.destroy(); this.end(); return; }
      this.sinceOpening += bytes;
    }
    this.res.write(frame);
  }
}
