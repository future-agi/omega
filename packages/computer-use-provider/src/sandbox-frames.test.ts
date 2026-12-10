import { describe, expect, it } from "vitest";

import type { ComputerFrame } from "./desktop.js";
import { jpeg, png, seedOf, standIn, wire } from "./desktop-frames.test-support.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";

type ExecResult = Awaited<ReturnType<SandboxExec>>;
interface ExecCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: Parameters<SandboxExec>[2];
}

const ok = (stdout = ""): ExecResult => ({ exitCode: 0, stdout: new TextEncoder().encode(stdout), stderr: "" });

/** An executor that answers the display probe and records every command, with an optional reply for the capture cleanup. */
function fakeExec(cleanup?: (call: ExecCall) => ExecResult | Promise<ExecResult>) {
  const calls: ExecCall[] = [];
  const exec: SandboxExec = async (command, args, options) => {
    const call = { command, args: [...args], options };
    calls.push(call);
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return ok("1280 800\n");
    if (command === "sh" && args[0] === "-c" && String(args[1]).includes("omega-frames-")) return cleanup === undefined ? ok() : cleanup(call);
    return ok();
  };
  return { exec, calls, cleanups: () => calls.filter((call) => call.command === "sh" && String(call.args[1]).includes("omega-frames-")) };
}

function started(options: { cleanup?: Parameters<typeof fakeExec>[0]; onFrameCleanupError?: (message: string) => void; fake?: ReturnType<typeof fakeExec> } = {}) {
  const fake = options.fake ?? fakeExec(options.cleanup);
  const standin = standIn();
  const streamed: { command: string; args: string[]; env: Record<string, string> | undefined }[] = [];
  const desktop = new SandboxComputerDesktop({
    exec: fake.exec,
    stream: (command, args, streamOptions) => {
      streamed.push({ command, args: [...args], env: streamOptions?.env });
      return standin.streamRunner([command, ...args]);
    },
    ...(options.onFrameCleanupError === undefined ? {} : { onFrameCleanupError: options.onFrameCleanupError })
  } as ConstructorParameters<typeof SandboxComputerDesktop>[0]);
  return { desktop, fake, standin, streamed };
}

/** The desktop's `frames`, after checking it has one: a desktop with no stream leaves it out. */
function framesOf(desktop: SandboxComputerDesktop): NonNullable<SandboxComputerDesktop["frames"]> {
  expect(desktop.frames).toBeTypeOf("function");
  return desktop.frames!.bind(desktop);
}

describe("SandboxComputerDesktop pushed frames", () => {
  it("offers frames only when the sandbox can stream a command", () => {
    const fake = fakeExec();
    expect(new SandboxComputerDesktop({ exec: fake.exec }).frames).toBeUndefined();
    expect(started().desktop.frames).toBeTypeOf("function");
  });

  it("refuses frames before the desktop starts", () => {
    const { desktop } = started();
    expect(() => framesOf(desktop)({ signal: new AbortController().signal })).toThrow(/not running/u);
  });

  it("starts one tagged capture in the sandbox with the display in its environment and delivers whole frames", async () => {
    const { desktop, standin, streamed } = started();
    await desktop.start();
    const abort = new AbortController();
    const iterator = framesOf(desktop)({ signal: abort.signal, format: "jpeg", fps: 20, quality: 70 })[Symbol.asyncIterator]();
    expect(streamed).toHaveLength(1);
    const [capture] = streamed;
    expect(capture!.command).toBe("sh");
    expect(capture!.args.slice(0, 2)).toEqual(["-c", expect.stringContaining("x11grab")]);
    expect(capture!.args[2]).toMatch(/^omega-frames-[0-9a-f]{8}$/u);
    expect(capture!.args.slice(3)).toEqual([capture!.args[2]!.slice("omega-frames-".length), "jpg", "11", "20"]);
    expect(capture!.env).toEqual({ DISPLAY: ":99" });
    const pending = iterator.next();
    standin.emit(wire(jpeg(1280, 800, 7)));
    const step = await pending;
    expect(step.done).toBe(false);
    expect(step.value).toMatchObject({ format: "jpeg", width: 1280, height: 800 });
    expect(seedOf(step.value as ComputerFrame)).toBe(7);
    abort.abort();
  });

  it("shares one capture between consumers and ends it, in the sandbox too, when the last one leaves", async () => {
    const { desktop, fake, standin, streamed } = started();
    await desktop.start();
    const first = new AbortController();
    const second = new AbortController();
    framesOf(desktop)({ signal: first.signal });
    framesOf(desktop)({ signal: second.signal });
    expect(streamed).toHaveLength(1);
    first.abort();
    expect(standin.kills).toBe(0);
    second.abort();
    expect(standin.kills).toBe(1);
    const id = streamed[0]!.args[2]!.slice("omega-frames-".length);
    await expect.poll(() => fake.cleanups().length).toBe(1);
    // The sandbox's own commands end the capture by its id; killing the host's side does not stop what runs inside.
    expect(fake.cleanups()[0]!.args.slice(1)).toEqual([expect.stringContaining("kill"), "sh", id, ""]);
  });

  it("ends every capture in the sandbox and waits for that before stop resolves, then refuses new frames", async () => {
    let finishCleanup: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { finishCleanup = resolve; });
    const { desktop, fake, standin } = started({ cleanup: async () => { await gate; return ok(); } });
    await desktop.start();
    const frames = framesOf(desktop)({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    const reading = frames.next();
    let stopped = false;
    const stopping = desktop.stop().then(() => { stopped = true; });
    await expect.poll(() => fake.cleanups().length).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    finishCleanup!();
    await stopping;
    expect(standin.kills).toBe(1);
    expect(await reading).toMatchObject({ done: true });
    expect(() => framesOf(desktop)({ signal: new AbortController().signal })).toThrow(/stopping|not running/u);
  });

  it("ends the consumer with a fixed error for a frame of the wrong size", async () => {
    const { desktop, standin } = started();
    await desktop.start();
    const frames = framesOf(desktop)({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    const pending = frames.next();
    standin.emit(wire(jpeg(640, 480, 1)));
    await expect(pending).rejects.toThrow(/size|1280/u);
  });

  it("ends the consumer when the capture exits, without copying what it wrote to stderr", async () => {
    const { desktop, standin } = started();
    await desktop.start();
    const frames = framesOf(desktop)({ signal: new AbortController().signal })[Symbol.asyncIterator]();
    const pending = frames.next();
    standin.die(1, "secret-token-in-stderr");
    const error = await pending.then(() => undefined, (caught: Error) => caught);
    expect(error?.message).toMatch(/frame capture ended \(exit 1\)/u);
    expect(error?.message).not.toContain("secret-token");
  });

  it("refuses a second format on a running capture and a bad option before any capture starts", async () => {
    const { desktop, streamed } = started();
    await desktop.start();
    expect(() => framesOf(desktop)({ signal: new AbortController().signal, quality: 0 })).toThrow(/quality/u);
    expect(() => framesOf(desktop)({ signal: new AbortController().signal, maxBytes: 0 })).toThrow(/maxBytes/u);
    expect(() => framesOf(desktop)({ signal: new AbortController().signal, format: "gif" as never })).toThrow(/format/u);
    expect(streamed).toHaveLength(0);
    framesOf(desktop)({ signal: new AbortController().signal, format: "jpeg" });
    expect(() => framesOf(desktop)({ signal: new AbortController().signal, format: "png" })).toThrow(/differs/u);
  });

  it("clamps the rate to 30 and starts a png capture without a quality scale", async () => {
    const { desktop, streamed, standin } = started();
    await desktop.start();
    const iterator = framesOf(desktop)({ signal: new AbortController().signal, format: "png", fps: 500 })[Symbol.asyncIterator]();
    expect(streamed[0]!.args.slice(4)).toEqual(["png", "", "30"]);
    const pending = iterator.next();
    standin.emit(wire(png(1280, 800, 3)));
    expect((await pending).value).toMatchObject({ format: "png", width: 1280, height: 800 });
  });

  it("reports a failed capture cleanup instead of dropping it, and keeps the capture's id to end it again", async () => {
    const messages: string[] = [];
    let attempts = 0;
    const { desktop, fake } = started({
      onFrameCleanupError: (message) => messages.push(message),
      cleanup: () => (++attempts === 1 ? { exitCode: 1, stdout: new Uint8Array(), stderr: "boom" } : ok())
    });
    await desktop.start();
    const abort = new AbortController();
    framesOf(desktop)({ signal: abort.signal });
    abort.abort();
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0]).toMatch(/ending a desktop frame capture failed/u);
    expect(messages[0]).not.toContain("boom");
    // The next capture's start retries the id the failed cleanup left.
    const again = new AbortController();
    framesOf(desktop)({ signal: again.signal });
    await expect.poll(() => fake.cleanups().length).toBe(2);
    // The retry names the capture whose cleanup failed, not the new live one.
    expect(fake.cleanups()[1]!.args[3]).toBe(fake.cleanups()[0]!.args[3]);
    again.abort();
  });

  it("ends only its own captures when it stops, never every capture in a sandbox another desktop shares", async () => {
    const shared = fakeExec();
    const first = started({ fake: shared });
    const second = started({ fake: shared });
    await Promise.all([first.desktop.start(), second.desktop.start()]);
    framesOf(first.desktop)({ signal: new AbortController().signal });
    framesOf(second.desktop)({ signal: new AbortController().signal });
    const firstId = first.streamed[0]!.args[3]!;
    await first.desktop.stop();
    const cleanups = shared.cleanups();
    expect(cleanups.length).toBeGreaterThan(0);
    // Every command the stop sent in the shared sandbox names the first desktop's capture alone; none is an end-every-capture sweep.
    for (const call of cleanups) expect(call.args[3]!.split(" ")).toEqual([firstId]);
    expect(second.standin.kills).toBe(0);
  });

  it("reports a capture whose process has already exited instead of waiting on a finished capture", async () => {
    const fake = fakeExec();
    let starts = 0;
    const desktop = new SandboxComputerDesktop({
      exec: fake.exec,
      stream: () => {
        starts += 1;
        return { onStdout() {}, onExit(callback) { callback(1, "boom"); }, kill() {} };
      }
    } as ConstructorParameters<typeof SandboxComputerDesktop>[0]);
    await desktop.start();
    expect(() => framesOf(desktop)({ signal: new AbortController().signal })).toThrow(/ended as it started/u);
    expect(() => framesOf(desktop)({ signal: new AbortController().signal })).toThrow(/ended as it started/u);
    expect(starts).toBe(2);
  });

  it("shares one stop between concurrent calls, so a second call cannot end a desktop that started again", async () => {
    const { desktop, fake } = started();
    await desktop.start();
    framesOf(desktop)({ signal: new AbortController().signal });
    const stops = [desktop.stop(), desktop.stop()];
    await Promise.all(stops);
    expect(fake.cleanups()).toHaveLength(1);
    await desktop.start();
    expect(desktop.isRunning()).toBe(true);
  });

  it("does not let a cleanup reporter that throws become an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const record = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", record);
    try {
      const { desktop, fake } = started({ onFrameCleanupError: () => { throw new Error("reporter failed"); }, cleanup: () => ({ exitCode: 1, stdout: new Uint8Array(), stderr: "" }) });
      await desktop.start();
      const abort = new AbortController();
      framesOf(desktop)({ signal: abort.signal });
      abort.abort();
      await expect.poll(() => fake.cleanups().length).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("keeps a capture whose cleanup failed across a stop and a restart, and ends it with the next cleanup", async () => {
    let calls = 0;
    const { desktop, fake } = started({ onFrameCleanupError: () => undefined, cleanup: () => (++calls <= 2 ? { exitCode: 1, stdout: new Uint8Array(), stderr: "" } : ok()) });
    await desktop.start();
    const abort = new AbortController();
    framesOf(desktop)({ signal: abort.signal });
    abort.abort();
    await expect.poll(() => fake.cleanups().length).toBe(1);
    const lostId = fake.cleanups()[0]!.args[3]!;
    await desktop.stop();
    await desktop.start();
    const again = new AbortController();
    framesOf(desktop)({ signal: again.signal });
    again.abort();
    await expect.poll(() => fake.cleanups().length).toBeGreaterThanOrEqual(3);
    expect(fake.cleanups().at(-1)!.args[3]!.split(" ")).toContain(lostId);
  });

  it("gives a fixed error, without the adapter's own message, when the stream cannot start", async () => {
    const fake = fakeExec();
    const desktop = new SandboxComputerDesktop({ exec: fake.exec, stream: () => { throw new Error("denied for token abc123"); } } as ConstructorParameters<typeof SandboxComputerDesktop>[0]);
    await desktop.start();
    const error = (() => { try { framesOf(desktop)({ signal: new AbortController().signal }); } catch (caught) { return caught as Error; } return undefined; })();
    expect(error?.message).toMatch(/could not start/u);
    expect(error?.message).not.toContain("abc123");
  });

  it("ends a capture whose stream spawned and then threw when the desktop stops", async () => {
    const fake = fakeExec();
    const spawned: string[] = [];
    const desktop = new SandboxComputerDesktop({
      exec: fake.exec,
      stream: (_command: string, args: readonly string[]) => { spawned.push(String(args[3])); throw new Error("the stream broke after the spawn"); }
    } as ConstructorParameters<typeof SandboxComputerDesktop>[0]);
    await desktop.start();
    expect(() => framesOf(desktop)({ signal: new AbortController().signal })).toThrow(/could not start/u);
    expect(spawned).toHaveLength(1);
    await desktop.stop();
    const ended = fake.cleanups().flatMap((call) => String(call.args[3]).split(" "));
    expect(ended).toContain(spawned[0]);
  });
});
