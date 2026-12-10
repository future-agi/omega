import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult } from "./command-runner.js";
import { jpeg, pngChunk, png, setup, wire } from "./desktop-frames.test-support.js";
import { checkJpegStructure } from "./frame-stream.js";

afterEach(() => { vi.useRealTimers(); });

const scriptOf = (argv: readonly string[]): string => argv[argv.indexOf("-c") + 1]!;
const cleanupCalls = (calls: readonly (readonly string[])[]) => calls.filter((argv) => argv[1] === "exec" && argv.includes("-c") && scriptOf(argv).includes("kill"));
const idOf = (argv: readonly string[]): string => argv[argv.indexOf("-c") + 3]!;
const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };

/** The captures one cleanup call would end, among `ids` that exist inside the container when its sweep reaches them. */
function victims(argv: readonly string[], ids: readonly string[]): string[] {
  const end = argv.at(-2)!;
  const keep = argv.at(-1)!;
  return ids.filter((id) => (end !== "" ? end.split(" ").includes(id) : id !== keep));
}

async function firstError(iterator: AsyncIterator<unknown>): Promise<string> {
  try { await iterator.next(); } catch (error) { return (error as Error).message; }
  return "";
}

describe("the start-up sweep spares a live capture (item 1)", () => {
  it("open A, abort, open B inside the sweep window: no cleanup call can end B, and B keeps delivering", async () => {
    const { desktop, standin, calls } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    a.abort();
    const b = new AbortController();
    const second = desktop.frames!({ signal: b.signal })[Symbol.asyncIterator]();
    expect(standin.spawns).toHaveLength(2);
    const ids = standin.spawns.map(idOf);
    standin.emit(wire(jpeg(1280, 800, 1)));
    expect((await second.next()).value.width).toBe(1280);
    expect(cleanupCalls(calls).length).toBeGreaterThan(0);
    for (const call of cleanupCalls(calls)) {
      expect(victims(call, ids)).not.toContain(ids[1]);
      expect(call.at(-2)).not.toBe(""); // only a Stop's retry ends every capture
    }
    expect(standin.live).toBe(1);
    b.abort();
  });

  it("a capture's cleanup that fails is retried by id with the next one, and dropped once one exits 0", async () => {
    let failing = true;
    const { desktop, standin, calls } = setup({ reply: (argv) => (failing && argv.includes("-c") && scriptOf(argv).includes("kill") ? { code: 1 } : {}) });
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    a.abort();
    await vi.waitFor(() => expect(cleanupCalls(calls)).toHaveLength(1));
    const first = idOf(standin.spawns[0]!);
    expect(cleanupCalls(calls)[0]!.at(-2)).toBe(first);
    failing = false;
    const b = new AbortController();
    void desktop.frames!({ signal: b.signal });
    const second = idOf(standin.spawns[1]!);
    b.abort();
    await vi.waitFor(() => expect(cleanupCalls(calls).some((argv) => argv.at(-2)!.split(" ").includes(second))).toBe(true));
    const last = cleanupCalls(calls).at(-1)!;
    expect(last.at(-2)!.split(" ").sort()).toEqual([first, second].sort());
    const c = new AbortController();
    void desktop.frames!({ signal: c.signal });
    c.abort();
    await vi.waitFor(() => expect(cleanupCalls(calls).length).toBeGreaterThan(2));
    expect(cleanupCalls(calls).at(-1)!.at(-2)).toBe(idOf(standin.spawns[2]!)); // A and B were confirmed ended
  });

  it("refuses a new capture while a Stop retry's end-all sweep runs, and accepts one after", async () => {
    let removals = 0;
    let release!: (result: CommandResult) => void;
    const held = new Promise<CommandResult>((resolve) => { release = resolve; });
    const { desktop } = setup({
      desktop: {
        runner: async (argv) => {
          if (argv[1] === "rm" && (removals += 1) === 1) return { ...ok, code: 1, stderr: "daemon unavailable" };
          if (argv.includes("-c") && scriptOf(argv).includes("kill") && argv.at(-2) === "" && argv.at(-1) === "") return held;
          return ok;
        }
      }
    });
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
    await desktop.stop();
    await desktop.start().catch(() => undefined);
    const b = new AbortController();
    expect(() => desktop.frames!({ signal: b.signal })).toThrow(/ending every|sweep/);
    release(ok);
    await vi.waitFor(() => expect(() => { desktop.frames!({ signal: b.signal }); }).not.toThrow());
    b.abort();
    a.abort();
  });
});

describe("the JPEG walker needs entropy data after the scan header (item 2)", () => {
  const bare = Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x05, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xda, 0x00, 0x04, 0xff, 0xd9]);
  const empty = Uint8Array.from([...bare.slice(0, 21), 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);

  it.each([["a scan header that swallows the end marker", bare], ["a scan with no entropy byte", empty]])("refuses %s", (_name, bytes) => {
    expect(typeof checkJpegStructure(bytes)).toBe("string");
  });

  it("refuses it as a frame, ending the capture with an error", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal, maxBytes: 8 * 1024 * 1024 })[Symbol.asyncIterator]();
    standin.emit(wire(bare));
    expect(await firstError(iterator)).toMatch(/JPEG/);
    expect(standin.live).toBe(0);
  });

  it("still accepts a scan with one entropy byte", () => {
    expect(typeof checkJpegStructure(jpeg(1280, 800, 1))).toBe("object");
  });
});

describe("the splitter carries the capture tag (item 3)", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-frames-tag-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("puts omega-frames-<id> in the perl splitter's command line", async () => {
    const { desktop, standin } = setup();
    await desktop.start();
    const a = new AbortController();
    void desktop.frames!({ signal: a.signal });
    const argv = standin.spawns[0]!;
    const id = idOf(argv);
    a.abort();
    const stub = join(dir, "ffmpeg");
    writeFileSync(stub, "#!/bin/sh\nsleep 30\n");
    chmodSync(stub, 0o755);
    const child = spawn("sh", argv.slice(argv.indexOf("-c")), { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` }, stdio: "ignore", detached: true });
    try {
      const tagged = (): string[] => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
        try { return [readFileSync(`/proc/${pid}/cmdline`, "latin1").replaceAll("\0", " ")]; } catch { return []; }
      }).filter((cmd) => cmd.includes(`omega-frames-${id}`));
      await vi.waitFor(() => expect(tagged().some((cmd) => cmd.startsWith("perl"))).toBe(true), { timeout: 10_000 });
    } finally {
      try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
    }
  });

});

describe("a PNG checksum error holds a fixed reason (item 4)", () => {
  it("does not repeat the raw chunk-type bytes", async () => {
    const whole = png(1280, 800, 1);
    const frame = Uint8Array.from([...whole.slice(0, 33), ...pngChunk("\u001b[3m", [1, 2, 3], 0), ...whole.slice(33)]);
    const { desktop, standin } = setup();
    await desktop.start();
    const iterator = desktop.frames!({ signal: new AbortController().signal, format: "png", maxBytes: 8 * 1024 * 1024 })[Symbol.asyncIterator]();
    standin.emit(wire(frame));
    const message = await firstError(iterator);
    expect(message).toMatch(/checksum/);
    expect(message).not.toMatch(/\u001b|\[3m/);
  });
});

describe("the FrameHub TSDoc (item 5)", () => {
  it("sits directly above the class", () => {
    const source = readFileSync(new URL("./frame-stream.ts", import.meta.url), "utf8");
    expect(source).toMatch(/\/\*\* One capture process and the consumers sharing it\. \*\/\nexport class FrameHub/);
  });
});
