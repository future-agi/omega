// The SSE writer's blank line after a frame (STUDIO_SSE_NUDGE_MS): WebKit's fetch reader hands a page the rest of a
// frame larger than 128 bytes only when the next bytes arrive, so the writer sends one blank line a moment after the
// last frame of a burst. The protocol's own reader takes that line for nothing: no frame, no comment (no heartbeat).
// And what a slow reader may leave queued: 1 MB of what came after the stream's opening frames, which never count.

import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioSseParser, type StudioSseFrame } from "@omega/studio-protocol";
import { StudioOpenStreams, StudioSseWriter, STUDIO_SSE_NUDGE_MS } from "./sse-writer.js";

/** The parts of a response the writer touches, recording each write. */
function fakeResponse(): { readonly res: ServerResponse; readonly writes: string[]; ended(): boolean } {
  const writes: string[] = [];
  let ended = false;
  const res = {
    destroyed: false,
    get writableEnded() { return ended; },
    writableLength: 0,
    writeHead() { return res; },
    flushHeaders() { /* headers are not recorded */ },
    once() { return res; },
    write(chunk: string) { writes.push(chunk); return true; },
    end() { ended = true; return res; },
    destroy() { ended = true; return res; }
  };
  return { res: res as unknown as ServerResponse, writes, ended: () => ended };
}

function frame(id: string, nodeId: string): { id: string; kind: string; data: { kind: string; nodeId: string; pad: string } } {
  return { id, kind: "workflow.step.started", data: { kind: "workflow.step.started", nodeId, pad: "x".repeat(300) } };
}

describe("StudioSseWriter: one blank line after the last frame", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("writes it STUDIO_SSE_NUDGE_MS after a frame, and once after a burst, after its last frame", () => {
    const { res, writes } = fakeResponse();
    const writer = new StudioSseWriter(res, 0, new StudioOpenStreams());
    expect(writer.start()).toBe(true);
    const one = frame("1", "write");
    writer.event(one.id, one.kind, one.data);
    vi.advanceTimersByTime(STUDIO_SSE_NUDGE_MS - 1);
    expect(writes).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(writes.slice(1)).toEqual(["\n"]);
    // A burst: each frame moves the line, so it follows the last one.
    const [a, b] = [frame("2", "review"), frame("3", "verdict")];
    writer.event(a.id, a.kind, a.data);
    vi.advanceTimersByTime(STUDIO_SSE_NUDGE_MS / 2);
    writer.events([b]);
    vi.advanceTimersByTime(STUDIO_SSE_NUDGE_MS - 1);
    expect(writes.slice(2)).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(writes.slice(4)).toEqual(["\n"]);
    vi.advanceTimersByTime(10 * STUDIO_SSE_NUDGE_MS);
    expect(writes).toHaveLength(5);
    writer.end();
  });

  it("writes none after a comment (a heartbeat needs none), and none once the stream has ended", () => {
    const { res, writes, ended } = fakeResponse();
    const writer = new StudioSseWriter(res, 0, new StudioOpenStreams());
    writer.start();
    writer.comment("hb");
    vi.advanceTimersByTime(10 * STUDIO_SSE_NUDGE_MS);
    expect(writes).toEqual([": hb\n\n"]);
    const one = frame("1", "write");
    writer.event(one.id, one.kind, one.data);
    writer.end();
    vi.advanceTimersByTime(10 * STUDIO_SSE_NUDGE_MS);
    expect(writes).toHaveLength(2);
    expect(ended()).toBe(true);
  });

  it("the protocol's reader takes the blank line for nothing: the same frames, no comment, the last id kept", () => {
    const { res, writes } = fakeResponse();
    const writer = new StudioSseWriter(res, 0, new StudioOpenStreams());
    writer.start();
    const [a, b] = [frame("1", "write"), frame("2", "review")];
    writer.event(a.id, a.kind, a.data);
    vi.advanceTimersByTime(STUDIO_SSE_NUDGE_MS);
    writer.event(b.id, b.kind, b.data);
    vi.advanceTimersByTime(STUDIO_SSE_NUDGE_MS);
    writer.end();
    expect(writes.filter((text) => text === "\n")).toHaveLength(2);
    const frames: StudioSseFrame[] = [];
    const comments: string[] = [];
    const parser = new StudioSseParser((item) => frames.push(item), (text) => comments.push(text));
    // Fed as one text and as the writes arrived: the same two frames either way.
    parser.push(writes.join(""));
    for (const text of writes) parser.push(text);
    expect(frames.map((item) => [item.id, item.event, JSON.parse(item.data).nodeId])).toEqual([
      ["1", "workflow.step.started", "write"], ["2", "workflow.step.started", "review"],
      ["1", "workflow.step.started", "write"], ["2", "workflow.step.started", "review"]
    ]);
    expect(comments).toEqual([]);
  });
});

describe("StudioSseWriter: what a slow reader may leave queued", () => {
  const MB = 1_000_000;
  /** A response that keeps every byte until `read`, counted as Node does: with the chunk framing around each write. */
  function slowReader() {
    const { res, ended } = fakeResponse();
    const queue = res as unknown as { writableLength: number; write(chunk: string): boolean };
    queue.write = (chunk) => {
      const bytes = Buffer.byteLength(chunk);
      queue.writableLength += bytes + bytes.toString(16).length + 4;
      return false;
    };
    const writer = new StudioSseWriter(res, 0, new StudioOpenStreams());
    writer.start();
    let id = 0;
    const next = (bytes: number) => ({ id: String((id += 1)), kind: "studio.model.delta", data: { text: "x".repeat(bytes) } });
    return {
      dropped: ended, writer,
      opening: (bytes: number) => { writer.events([next(bytes)], { opening: true }); },
      live: (bytes: number) => { const one = next(bytes); writer.event(one.id, one.kind, one.data); },
      queued: () => queue.writableLength,
      read: (left: number) => { queue.writableLength = left; }
    };
  }

  it("keeps a reader whose opening is over 1 MB in many small frames, and the live events after it", () => {
    const stream = slowReader();
    for (let i = 0; i < 6_000; i += 1) stream.opening(400);
    expect([stream.dropped(), stream.queued() > 2 * MB]).toEqual([false, true]);
    stream.writer.event(undefined, "studio.replayed", { kind: "studio.replayed" });
    for (let i = 0; i < 500; i += 1) stream.live(400);
    expect(stream.dropped()).toBe(false);
    // Read down into the last of the opening: what is left of it still does not count.
    stream.read(MB);
    for (let i = 0; i < 500; i += 1) stream.live(400);
    expect(stream.dropped()).toBe(false);
  });

  it("a real connection gets a 2.6 MB opening of 6,000 frames and the live event after it", async () => {
    const server = createServer((_req, res) => {
      const writer = new StudioSseWriter(res, 0, new StudioOpenStreams());
      writer.start();
      for (let id = 1; id <= 6_000; id += 1) writer.events([frame(String(id), "write")], { opening: true });
      const live = frame("6001", "review");
      writer.event(live.id, live.kind, live.data);
      writer.end();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    try {
      const ids: Array<string | undefined> = [];
      const parser = new StudioSseParser((item) => ids.push(item.id));
      parser.push(await (await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/`)).text());
      expect([ids.length, ids.at(-1)]).toEqual([6_001, "6001"]);
    } finally { server.close(); }
  });

  it("drops a reader that leaves more than 1 MB queued after the opening, and one with no opening at the same bound", () => {
    for (const opening of [0, 3]) {
      const stream = slowReader();
      for (let i = 0; i < opening; i += 1) stream.opening(MB);
      for (let i = 0; i < 9; i += 1) stream.live(100_000);
      expect(stream.dropped()).toBe(false);
      stream.live(100_000);
      expect(stream.dropped()).toBe(true);
    }
  });

  it("holds a reader that has read the opening to the plain bound", () => {
    const stream = slowReader();
    stream.opening(3 * MB);
    for (let i = 0; i < 5; i += 1) stream.live(100_000);
    stream.read(0);
    for (let i = 0; i < 9; i += 1) stream.live(100_000);
    expect(stream.dropped()).toBe(false);
    stream.live(100_000);
    expect(stream.dropped()).toBe(true);
  });
});
