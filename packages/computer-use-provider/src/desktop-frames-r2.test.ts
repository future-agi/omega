import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { getEventListeners } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { StreamingProcess } from "./command-runner.js";
import { crc32, jpeg, pngChunk, png, setup, wire } from "./desktop-frames.test-support.js";
import { DockerDesktop } from "./docker-desktop.js";
import { FrameHub } from "./frame-stream.js";

afterEach(() => { vi.useRealTimers(); });

const scriptOf = (argv: readonly string[]): string => argv[argv.indexOf("-c") + 1]!;
const cleanupCalls = (calls: readonly (readonly string[])[]) => calls.filter((argv) => argv[1] === "exec" && argv.includes("-c") && scriptOf(argv).includes("kill"));

async function firstError(iterator: AsyncIterator<unknown>): Promise<string> {
  try { await iterator.next(); } catch (error) { return (error as Error).message; }
  return "";
}

describe("frames must match the screen and be structurally whole (item 1)", () => {
  const refusals: [string, Uint8Array, "jpeg" | "png"][] = [
    ["a PNG declaring 60000x60000", png(60000, 60000, 1), "png"],
    ["a PNG of 3840x2160 on a 1280x800 desktop", png(3840, 2160, 1), "png"],
    ["a JPEG of 3840x2160 on a 1280x800 desktop", jpeg(3840, 2160, 1), "jpeg"],
    ["a JPEG of 1280x799", jpeg(1280, 799, 1), "jpeg"],
    ["a PNG with a byte after IEND", Uint8Array.from([...png(1280, 800, 1), 0]), "png"],
    ["a PNG whose chunk CRC is wrong", Uint8Array.from([...png(1280, 800, 1).slice(0, 8), ...pngChunk("IHDR", [0, 0, 5, 0, 0, 0, 3, 0x20, 8, 2, 0, 0, 0], 1), ...pngChunk("IEND", [])]), "png"],
    ["a PNG with no IEND", Uint8Array.from(png(1280, 800, 1).slice(0, -12)), "png"],
    ["a PNG without IHDR at bytes 12-15", Uint8Array.from([...png(1280, 800, 1).slice(0, 12), ...new TextEncoder().encode("XXXX"), ...png(1280, 800, 1).slice(16)]), "png"],
    ["a JPEG without FFD9", jpeg(1280, 800, 1).slice(0, -2), "jpeg"],
    ["two JPEGs in one frame", Uint8Array.from([...jpeg(1280, 800, 1), ...jpeg(1280, 800, 2)]), "jpeg"],
    ["a JPEG with no SOS", Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 3, 0x20, 5, 0, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]), "jpeg"],
    ["a JPEG whose scan header swallows the end marker (FFDA 0004 FFD9)", Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 3, 0x20, 5, 0, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x04, 0xff, 0xd9]), "jpeg"]
  ];

  it.each(refusals)("refuses %s, ending the capture with an error", async (_name, frame, format) => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal, format, maxBytes: 8 * 1024 * 1024 })[Symbol.asyncIterator]();
    standin.emit(wire(frame));
    expect(await firstError(iterator)).toMatch(/screen|PNG|JPEG|frame/);
    expect(standin.live).toBe(0);
  });

  it("accepts structurally whole frames of the screen's size", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    const jpegs = desktop.frames!({ signal: a.signal })[Symbol.asyncIterator]();
    standin.emit(wire(jpeg(1280, 800, 3, 1000)));
    expect((await jpegs.next()).value).toMatchObject({ width: 1280, height: 800 });
    a.abort();
    const b = new AbortController();
    const pngs = desktop.frames!({ signal: b.signal, format: "png" })[Symbol.asyncIterator]();
    standin.emit(wire(png(1280, 800, 3, 1000)));
    expect((await pngs.next()).value).toMatchObject({ width: 1280, height: 800 });
    b.abort();
  });

  it("names the screen in the error for a frame of another size", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal, format: "png" })[Symbol.asyncIterator]();
    standin.emit(wire(png(60000, 60000, 1)));
    expect(await firstError(iterator)).toMatch(/60000x60000.*1280x800/);
  });
});

describe("the in-container splitter cuts a PNG by its chunk lengths (item 1)", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-frames-splitter-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the real capture script on this host with a stub ffmpeg that prints `stream`, and returns the wire output. */
  async function splitterOutput(format: "png" | "jpeg", stream: Uint8Array): Promise<Buffer> {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal, format });
    const argv = standin.spawns[0]!;
    a.abort();
    const fixture = join(dir, `${format}.bin`);
    writeFileSync(fixture, stream);
    const stub = join(dir, "ffmpeg");
    writeFileSync(stub, `#!/bin/sh\ncat ${fixture}\n`);
    chmodSync(stub, 0o755);
    const result = spawnSync("sh", argv.slice(argv.indexOf("-c")), { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` }, timeout: 20_000 });
    return result.stdout;
  }

  function parse(output: Buffer): Buffer[] {
    const frames: Buffer[] = [];
    let offset = 0;
    while (offset < output.length) {
      const newline = output.indexOf(0x0a, offset);
      const match = /^OMEGA-FRAME (\d+)$/.exec(output.subarray(offset, newline).toString("latin1"));
      if (match === null) throw new Error(`no header at ${offset}: ${output.subarray(offset, offset + 20).toString("latin1")}`);
      const length = Number(match[1]);
      frames.push(output.subarray(newline + 1, newline + 1 + length));
      offset = newline + 1 + length;
    }
    return frames;
  }

  it("emits a PNG whose stored row holds the bytes IEND AE 42 60 82 as one whole frame", async () => {
    const poison = [1, 2, 3, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82, 4, 5, 6];
    const first = png(1280, 800, 1, 0, poison);
    const second = png(1280, 800, 2, 50);
    const frames = parse(await splitterOutput("png", Uint8Array.from([...first, ...second])));
    expect(frames.map((frame) => frame.toString("hex"))).toEqual([Buffer.from(first).toString("hex"), Buffer.from(second).toString("hex")]);
  });

  it("emits JPEG frames cut at their end marker", async () => {
    const frames = parse(await splitterOutput("jpeg", Uint8Array.from([...jpeg(1280, 800, 1, 30), ...jpeg(1280, 800, 2, 5)])));
    expect(frames.map((frame) => frame.length)).toEqual([jpeg(1280, 800, 1, 30).length, jpeg(1280, 800, 2, 5).length]);
  });

  it("checks the CRC helper against a known chunk", () => {
    expect(crc32(new TextEncoder().encode("IEND")).toString(16)).toBe("ae426082");
  });
});

describe("per-consumer limits (item 2)", () => {
  it("refuses a join whose format differs from the running capture's, so B never gets a frame outside its own limits", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal, format: "png", maxBytes: 8 * 1024 * 1024 });
    expect(() => desktop.frames!({ signal: new AbortController().signal, format: "jpeg", maxBytes: 64 * 1024 })).toThrow(/format.*png/);
    expect(standin.spawns).toHaveLength(1);
    a.abort();
  });

  it("refuses a join that asks for a higher byte cap than the running capture's", async () => {
    const { desktop } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal, maxBytes: 64 * 1024 });
    expect(() => desktop.frames!({ signal: new AbortController().signal, maxBytes: 1024 * 1024 })).toThrow(/maxBytes/);
    a.abort();
  });

  it("ends only the consumer whose own cap a frame breaks", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    const b = new AbortController();
    const first = desktop.frames!({ signal: a.signal, maxBytes: 1024 * 1024 })[Symbol.asyncIterator]();
    const second = desktop.frames!({ signal: b.signal, maxBytes: 64 * 1024 })[Symbol.asyncIterator]();
    standin.emit(wire(jpeg(1280, 800, 1, 100 * 1024)));
    expect((await first.next()).value.bytes.length).toBeGreaterThan(100 * 1024);
    expect(await firstError(second)).toMatch(/exceeds the 65536-byte frame cap/);
    expect(standin.live).toBe(1); // A's capture goes on
    standin.emit(wire(jpeg(1280, 800, 2)));
    expect((await first.next()).value.width).toBe(1280);
    a.abort();
  });
});

describe("capture identity and cleanup (items 3 and 4)", () => {
  it("tags the capture shell with its id and keeps no pid file", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    const argv = standin.spawns[0]!;
    const script = scriptOf(argv);
    const tail = argv.slice(argv.indexOf("-c") + 2);
    expect(tail[0]).toBe(`omega-frames-${tail[1]}`); // $0 and $1: the tag and the id
    expect(script).not.toContain(".pid");
    expect(script).not.toContain("/tmp"); // nothing is written there, so no exit trap has anything to remove
    a.abort();
  });

  it("ends a capture by the id in its command line, killing no pid read from a file", async () => {
    const { desktop, standin, calls } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    const id = standin.spawns[0]![standin.spawns[0]!.indexOf("-c") + 3]!;
    a.abort();
    await vi.waitFor(() => expect(cleanupCalls(calls).some((argv) => argv.at(-2) === id && argv.at(-1) === "")).toBe(true));
    const call = cleanupCalls(calls).find((argv) => argv.at(-2) === id && argv.at(-1) === "")!;
    expect(scriptOf(call)).not.toMatch(/\.pid|\$\(cat |cat "\$p"/);
    expect(scriptOf(call)).toContain("/proc/");
  });

  it("starting a capture runs no sweep: only a capture known to have ended is ended by id", async () => {
    const { desktop, calls } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    await Promise.resolve();
    expect(cleanupCalls(calls)).toHaveLength(0); // the superseded start-up sweep ended every capture but the live id
    a.abort();
  });
});

describe("the abort listener (item 5)", () => {
  it("is removed when a consumer leaves by break: 100 frames() calls on one signal leave none", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const abort = new AbortController();
    for (let call = 0; call < 100; call += 1) {
      const iterator = desktop.frames!({ signal: abort.signal })[Symbol.asyncIterator]();
      standin.emit(wire(jpeg(1280, 800, call)));
      for await (const frame of { [Symbol.asyncIterator]: () => iterator }) { void frame; break; }
    }
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
  });

  it("is removed when the consumer ends another way, and when the capture ends for everyone", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const abort = new AbortController();
    const failing = desktop.frames!({ signal: abort.signal })[Symbol.asyncIterator]();
    const other = desktop.frames!({ signal: abort.signal })[Symbol.asyncIterator]();
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(2);
    standin.emit(wire(new TextEncoder().encode("not an image")));
    await expect(failing.next()).rejects.toThrow();
    await expect(other.next()).rejects.toThrow();
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
  });
});

describe("capture arguments and errors (items 6 and 7)", () => {
  it("runs ffmpeg with one thread, so a capture cannot spend the container's process limit", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    expect(scriptOf(standin.spawns[0]!)).toMatch(/ffmpeg[^\n]*-threads 1 /);
    a.abort();
  });

  it("gives the consumer an exit code and a fixed reason, not the capture's stderr", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    standin.die(1, "Authorization: Bearer sk-secret-1234 \u001b[31m /home/omega/.ssh");
    const message = await firstError(iterator);
    expect(message).toMatch(/^the frame capture ended \(exit 1\)/);
    expect(message).not.toMatch(/sk-secret|Authorization|ssh|\u001b/);
    expect(message.length).toBeLessThan(160);
  });
});

describe("a failed stop and the hub's state (item 8)", () => {
  it("leaves frames and input in the same state: both reopened while the container may still run", async () => {
    let removals = 0;
    const { desktop } = setup({ reply: (argv) => (argv[1] === "rm" && (removals += 1) === 1 ? { code: 1, stderr: "daemon unavailable" } : {}) });
    await desktop.start();
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
    await expect(desktop.perform({ type: "move", x: 1, y: 1 })).resolves.toBeUndefined();
    const a = new AbortController();
    expect(() => desktop.frames!({ signal: a.signal })).not.toThrow();
    a.abort();
  });

  it("serves frames after a failed stop, a clean stop and a fresh start", async () => {
    let removals = 0;
    const { desktop, standin } = setup({ reply: (argv) => (argv[1] === "rm" && (removals += 1) === 1 ? { code: 1, stderr: "daemon unavailable" } : {}) });
    await desktop.start();
    await expect(desktop.stop()).rejects.toThrow();
    await desktop.stop();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    expect(standin.spawns).toHaveLength(1);
    a.abort();
  });

  it("a Stop that retries after a failed one sweeps the container for stray captures", async () => {
    let removals = 0;
    const { desktop, calls } = setup({ reply: (argv) => (argv[1] === "rm" && (removals += 1) === 1 ? { code: 1, stderr: "daemon unavailable" } : {}) });
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    await expect(desktop.stop()).rejects.toThrow();
    const before = calls.length;
    await desktop.stop();
    const sweeps = cleanupCalls(calls.slice(before)).filter((argv) => argv.at(-2) === "" && argv.at(-1) === "");
    expect(sweeps).toHaveLength(1);
    a.abort();
  });

  it("a hub whose kill() throws still ends its consumers and reports closed", async () => {
    let closed = 0;
    let cleaned = 0;
    const process: StreamingProcess = { onStdout() {}, onExit() {}, kill() { throw new Error("kill failed"); } };
    const hub = new FrameHub({
      format: "jpeg", maxBytes: 1024, screen: { width: 1280, height: 800 }, start: () => process, cleanup: () => { cleaned += 1; },
      closed: () => { closed += 1; }, now: () => 0
    } as never);
    hub.start();
    const iterator = hub.subscribe(new AbortController().signal, { maxBytes: 1024 })[Symbol.asyncIterator]();
    expect(() => hub.end(new Error("stop"))).not.toThrow();
    expect(closed).toBe(1);
    expect(cleaned).toBe(1);
    await expect(iterator.next()).rejects.toThrow("stop");
  });
});

describe("a custom runner without a stream runner (item 9)", () => {
  it("leaves frames unavailable and starts no docker", async () => {
    const calls: (readonly string[])[] = [];
    const desktop = new DockerDesktop({ name: "custom-runner", readyPollMs: 1, runner: async (argv) => { calls.push(argv); return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false }; } });
    await desktop.start();
    const abort = new AbortController();
    try {
      expect(() => desktop.frames!({ signal: abort.signal })).toThrow(/streamRunner/);
    } finally {
      abort.abort();
    }
  });
});

describe("the merged lines (item 10)", () => {
  it("a fresh start after a stop spawns a second capture", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    await desktop.stop();
    await desktop.start();
    const b = new AbortController();
    void desktop.frames!({ signal: b.signal });
    expect(standin.spawns).toHaveLength(2);
    b.abort();
  });

  it("a timed-out input action ends an open frames iteration without a capture cleanup exec", async () => {
    const { desktop, calls, standin } = setup({ reply: (argv) => (argv.includes("mousemove") ? { code: null, timedOut: true } : {}) , desktop: { inputSession: false } });
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    const before = calls.length; // the sweep a capture's start sends is already in
    await expect(desktop.perform({ type: "move", x: 1, y: 1 })).rejects.toThrow(/timed out/);
    expect((await iterator.next()).done).toBe(true);
    expect(standin.kills).toBe(1);
    expect(cleanupCalls(calls.slice(before)).filter((argv) => scriptOf(argv).includes("omega-frames"))).toHaveLength(0);
  });
});

describe("the other xdotool calls use the image's absolute path (item 11)", () => {
  it("cursorPosition, activeWindowTitle and windowTitles run /usr/bin/xdotool", async () => {
    const { desktop, calls } = setup({ reply: (argv) => (argv.includes("getmouselocation") ? { stdout: new TextEncoder().encode("X=1\nY=2\n") } : {}) });
    await desktop.start();
    await desktop.cursorPosition();
    await desktop.activeWindowTitle();
    await desktop.windowTitles();
    const used = calls.filter((argv) => argv[1] === "exec" && argv.some((part) => /getmouselocation|getactivewindow|getwindowname/.test(part)));
    expect(used).toHaveLength(3);
    for (const argv of used) {
      expect(argv).toContain("/usr/bin/xdotool");
      expect(argv.filter((part) => part === "xdotool")).toEqual([]);
      expect(argv.some((part) => part.length > 20 && /(^|[\s;(])xdotool\b/.test(part))).toBe(false);
    }
  });
});

describe("a capture that goes silent (the live pointer-move flake)", () => {
  it("ends with a stall error after 10 s without a frame, and says so", async () => {
    vi.useFakeTimers();
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    standin.emit(wire(jpeg(1280, 800, 1)));
    await iterator.next();
    await vi.advanceTimersByTimeAsync(9_900);
    standin.emit(wire(jpeg(1280, 800, 2))); // a frame inside the window restarts it
    expect((await iterator.next()).done).toBe(false);
    await vi.advanceTimersByTimeAsync(9_900);
    const outcome = firstError(iterator);
    let settled = false;
    void outcome.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await outcome).toMatch(/stalled: no frame arrived for 10000 ms/);
    expect(standin.live).toBe(0);
  });

  it("leaves no timer behind when the last consumer leaves", async () => {
    vi.useFakeTimers();
    const { desktop } = setup();
    await desktop.start();
    const abort = new AbortController();
    void desktop.frames!({ signal: abort.signal });
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    abort.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
