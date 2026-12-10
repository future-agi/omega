import { afterEach, describe, expect, it, vi } from "vitest";

import { jpeg, png, seedOf, setup, wire } from "./desktop-frames.test-support.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("DockerDesktop.frames", () => {
  it("is offered by the docker desktop and refused before start", async () => {
    const { desktop } = setup();
    expect(typeof desktop.frames).toBe("function");
    expect(() => desktop.frames!({ signal: new AbortController().signal })).toThrow("the desktop is not running");
  });

  it("yields frames in order from one capture process, with the size read from each frame", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const abort = new AbortController();
    const iterator = desktop.frames!({ signal: abort.signal })[Symbol.asyncIterator]();
    standin.emit(wire(jpeg(1280, 800, 1)));
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ format: "jpeg", width: 1280, height: 800 });
    expect(seedOf(first.value)).toBe(1);
    expect(typeof first.value.capturedAt).toBe("number");
    standin.emit(wire(jpeg(1280, 800, 2)));
    const second = await iterator.next();
    expect(seedOf(second.value)).toBe(2);
    expect(standin.spawns).toHaveLength(1);
    abort.abort();
    expect((await iterator.next()).done).toBe(true);
  });

  it("starts exactly one docker exec with the capture loop, the fps clamped to 1-30 and the format and quality as arguments", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    expect(standin.spawns).toHaveLength(1);
    const argv = standin.spawns[0]!;
    expect(argv.slice(0, 5)).toEqual(["docker", "exec", "--interactive", "cu-frames", "sh"]);
    // default 25 fps; jpeg at quality 70 is ffmpeg scale 11
    expect(argv.slice(7).join(" ")).toMatch(/ jpg 11 25$/);
    a.abort();

    const b = setup();
    await b.desktop.start();
    const fast = new AbortController();
    void b.desktop.frames!({ signal: fast.signal, fps: 500, format: "png" });
    expect(b.standin.spawns[0]!.at(-1)).toBe("30");
    expect(b.standin.spawns[0]!.at(-3)).toBe("png");
    fast.abort();

    const c = setup();
    await c.desktop.start();
    const slow = new AbortController();
    void c.desktop.frames!({ signal: slow.signal, fps: 0 });
    expect(c.standin.spawns[0]!.at(-1)).toBe("1");
    slow.abort();
  });

  it("keeps only the newest frame for a slow consumer: 1000 produced, one read every 100 ms, nothing queues", async () => {
    vi.useFakeTimers();
    const { desktop, standin } = setup();
    await desktop.start();
    const abort = new AbortController();
    const iterator = desktop.frames!({ signal: abort.signal })[Symbol.asyncIterator]();
    const seen: number[] = [];
    for (let tick = 1; tick <= 1000; tick += 1) {
      standin.emit(wire(jpeg(1280, 800, tick)));
      await vi.advanceTimersByTimeAsync(10);
      if (tick % 10 === 0) {
        const next = await iterator.next();
        seen.push(seedOf(next.value));
      }
    }
    // every read got the frame produced just before it, not an older queued one
    expect(seen).toHaveLength(100);
    expect(seen).toEqual(Array.from({ length: 100 }, (_, index) => ((index + 1) * 10) & 0xff));
    // nothing is pending: the next read waits
    let settled = false;
    void iterator.next().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(50);
    expect(settled).toBe(false);
    expect(desktop.pendingFrames()).toBeLessThanOrEqual(1);
    abort.abort();
  });

  it("ends the iteration with a clear error for a bad signature, and kills the capture", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    standin.emit(wire(new TextEncoder().encode("this is plainly not a jpeg")));
    await expect(iterator.next()).rejects.toThrow("not a JPEG");
    expect(standin.kills).toBe(1);
    expect(standin.live).toBe(0);
  });

  it("refuses a JPEG where PNG was asked for and a PNG where JPEG was asked for", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const asked = desktop.frames!({ signal: new AbortController().signal, format: "png" })[Symbol.asyncIterator]();
    standin.emit(wire(jpeg(1280, 800, 1)));
    await expect(asked.next()).rejects.toThrow("not a PNG");
    const jpegAsked = desktop.frames!({ signal: new AbortController().signal, format: "jpeg" })[Symbol.asyncIterator]();
    standin.emit(wire(png(1280, 800, 1)));
    await expect(jpegAsked.next()).rejects.toThrow("not a JPEG");
  });

  it("ends with a clear error when a frame is over the byte cap, before buffering it", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    standin.emit(new TextEncoder().encode(`OMEGA-FRAME ${1024 * 1024 + 1}\n`));
    await expect(iterator.next()).rejects.toThrow("exceeds the 1048576-byte frame cap");
    expect(standin.live).toBe(0);
  });

  it("accepts a larger frame when the cap is raised, up to 8 MiB, and refuses a higher cap", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const abort = new AbortController();
    const iterator = desktop.frames!({ signal: abort.signal, maxBytes: 8 * 1024 * 1024 })[Symbol.asyncIterator]();
    standin.emit(wire(jpeg(1280, 800, 9, 2 * 1024 * 1024)));
    const frame = await iterator.next();
    expect(frame.value.bytes.length).toBeGreaterThan(2 * 1024 * 1024);
    abort.abort();
    const other = setup();
    await other.desktop.start();
    expect(() => other.desktop.frames!({ signal: new AbortController().signal, maxBytes: 8 * 1024 * 1024 + 1 })).toThrow("maxBytes");
  });

  it("kills the exec on abort, removes the capture's leftovers inside the desktop, and leaves nothing running", async () => {
    const { desktop, standin, calls } = setup();
    await desktop.start();
    const abort = new AbortController();
    const iterator = desktop.frames!({ signal: abort.signal })[Symbol.asyncIterator]();
    expect(standin.live).toBe(1);
    abort.abort();
    expect((await iterator.next()).done).toBe(true);
    expect(standin.kills).toBe(1);
    expect(standin.live).toBe(0);
    await vi.waitFor(() => expect(calls.some((argv) => argv.includes("exec") && argv.join(" ").includes("kill"))).toBe(true));
    // the cleanup names this capture: the id the capture was started with
    const id = standin.spawns[0]!.at(-4)!;
    expect(calls.some((argv) => argv.join(" ").includes("kill") && argv.at(-2) === id && argv.at(-1) === "")).toBe(true);
    // a frame that arrives after the abort is dropped
    standin.emit(wire(jpeg(1280, 800, 1)));
    expect((await iterator.next()).done).toBe(true);
  });

  it("an already-aborted signal yields nothing and starts no capture", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const abort = new AbortController();
    abort.abort();
    const iterator = desktop.frames!({ signal: abort.signal })[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(true);
    expect(standin.spawns).toHaveLength(0);
    expect(standin.live).toBe(0);
  });

  it("shares one capture process between two consumers and stops it only when the last one leaves", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    const b = new AbortController();
    const first = desktop.frames!({ signal: a.signal })[Symbol.asyncIterator]();
    const second = desktop.frames!({ signal: b.signal })[Symbol.asyncIterator]();
    expect(standin.spawns).toHaveLength(1);
    standin.emit(wire(jpeg(1280, 800, 5)));
    expect(seedOf((await first.next()).value)).toBe(5);
    expect(seedOf((await second.next()).value)).toBe(5);
    a.abort();
    expect((await first.next()).done).toBe(true);
    expect(standin.kills).toBe(0);
    standin.emit(wire(jpeg(1280, 800, 6)));
    expect(seedOf((await second.next()).value)).toBe(6);
    b.abort();
    expect((await second.next()).done).toBe(true);
    expect(standin.kills).toBe(1);
    expect(standin.spawns).toHaveLength(1);
    // a later consumer starts a new capture
    const c = new AbortController();
    void desktop.frames!({ signal: c.signal });
    expect(standin.spawns).toHaveLength(2);
    c.abort();
  });

  it("ends every consumer when the desktop stops, and yields no frame from a stopped desktop", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    standin.emit(wire(jpeg(1280, 800, 1)));
    await desktop.stop();
    expect(standin.kills).toBe(1);
    standin.emit(wire(jpeg(1280, 800, 2)));
    // the frame taken before stop is gone with the desktop; the stream is over
    expect((await iterator.next()).done).toBe(true);
    expect(desktop.pendingFrames()).toBe(0);
  });

  it("refuses frames() while the desktop is stopping and after it stopped", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const stopping = desktop.stop();
    expect(() => desktop.frames!({ signal: new AbortController().signal })).toThrow(/stopping|not running/);
    await stopping;
    expect(() => desktop.frames!({ signal: new AbortController().signal })).toThrow("not running");
    expect(standin.spawns).toHaveLength(0);
  });

  it("raises the capture's exit code to the consumer, with a fixed reason and none of its stderr, when the exec dies on its own", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    standin.die(1, "scrot: Can't open X display");
    await expect(iterator.next()).rejects.toThrow("the frame capture ended (exit 1): the capture process failed");
  });

  it("assembles a frame that arrives in small pieces and frames that share one chunk", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal, format: "png" })[Symbol.asyncIterator]();
    const bytes = wire(png(1280, 800, 3));
    for (let index = 0; index < bytes.length; index += 5) standin.emit(bytes.slice(index, index + 5));
    const frame = await iterator.next();
    expect(frame.value).toMatchObject({ format: "png", width: 1280, height: 800 });
    const both = Uint8Array.from([...wire(png(1280, 800, 4)), ...wire(png(1280, 800, 5))]);
    standin.emit(both);
    expect(seedOf((await iterator.next()).value)).toBe(5);
  });
});
