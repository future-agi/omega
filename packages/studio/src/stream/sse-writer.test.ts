// The SSE writer's blank line after a frame (STUDIO_SSE_NUDGE_MS): WebKit's fetch reader hands a page the rest of a
// frame larger than 128 bytes only when the next bytes arrive, so the writer sends one blank line a moment after the
// last frame of a burst. The protocol's own reader takes that line for nothing: no frame, no comment (no heartbeat).

import type { ServerResponse } from "node:http";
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
