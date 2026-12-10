import { describe, expect, it } from "vitest";

import type { ComputerViewerEndpoint } from "./desktop.js";
import { INPUT_AND_CAPTURE, SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { TEST_PNG } from "./test-desktop.test-support.js";

/**
 * A move or click to the point the pointer is already at, on a sandbox desktop. `xdotool mousemove --sync X Y` waits for the pointer
 * to move, so to the current point it waits out xdotool's own sync timeout (about 15 s). The move to the point the pointer is at goes
 * without `--sync`; a move elsewhere keeps it. Each confirmed pointer command leaves the pointer at that command's last point, which the
 * desktop then knows without a command of its own. It reads the pointer (`xdotool getmouselocation --shell`) only when it does not know:
 * at the first pointer action after a start (it attaches to a display it did not start), after a failed pointer command, and before
 * each pointer action from a viewer's open on, since the person may move the pointer there. The read is not an input: it does not take the capture of
 * `performAndCapture`, and a failed read keeps `--sync` and blocks nothing.
 */
type ExecResult = Awaited<ReturnType<SandboxExec>>;
interface Call { readonly command: string; readonly args: readonly string[] }

interface Fake {
  pointer: { x: number; y: number };
  readonly calls: Call[];
  readFails?: boolean;
  failMove?: boolean;
  failDown?: boolean;
}

function follow(fake: Fake, args: readonly string[]): void {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== "mousemove") continue;
    const at = args[i + 1] === "--sync" ? i + 2 : i + 1;
    fake.pointer = { x: Number(args[at]), y: Number(args[at + 1]) };
  }
}

async function started(options: { viewer?: boolean } = {}): Promise<{ desktop: SandboxComputerDesktop; fake: Fake }> {
  const fake: Fake = { pointer: { x: 640, y: 400 }, calls: [] };
  const ok: ExecResult = { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
  const exec: SandboxExec = async (command, args) => {
    fake.calls.push({ command, args: [...args] });
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return { ...ok, stdout: new TextEncoder().encode("1280 800\n") };
    if (command === "xdotool" && args[0] === "getmouselocation") {
      if (fake.readFails === true) return { ...ok, exitCode: 1, stderr: "XGetInputFocus failed" };
      return { ...ok, stdout: new TextEncoder().encode(`X=${fake.pointer.x}\nY=${fake.pointer.y}\nSCREEN=0\nWINDOW=1\n`) };
    }
    if (command === "xdotool" && args[0] === "mousemove" && fake.failMove === true) {
      fake.failMove = false;
      return { ...ok, exitCode: 1, stderr: "XGetInputFocus failed" };
    }
    if (command === "xdotool" && args[0] === "mousedown" && fake.failDown === true) {
      fake.failDown = false;
      return { ...ok, exitCode: 1, stderr: "XTest failed" };
    }
    if (command === "xdotool") follow(fake, args);
    if (command === "sh" && args[1] === INPUT_AND_CAPTURE) { follow(fake, args.slice(4)); return { ...ok, stdout: TEST_PNG }; }
    if (command === "cat") return { ...ok, stdout: TEST_PNG };
    return ok;
  };
  const viewer = async (): Promise<ComputerViewerEndpoint> => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/t", close: async () => undefined });
  const desktop = new SandboxComputerDesktop({ exec, ...(options.viewer === true ? { viewer } : {}) });
  await desktop.start();
  fake.calls.length = 0;
  return { desktop, fake };
}

const isRead = (call: Call) => call.command === "xdotool" && call.args[0] === "getmouselocation";
const inputs = (fake: Fake) => fake.calls.filter((call) => call.command === "xdotool" && !isRead(call)).map((call) => [...call.args]);
const reads = (fake: Fake) => fake.calls.filter(isRead).length;
const unconfirmed = (desktop: SandboxComputerDesktop) => (desktop as unknown as { unconfirmedInput: boolean }).unconfirmedInput;

describe("the sandbox desktop's move to where the pointer already is", () => {
  it("reads the pointer once at the first move after a start and sends the move to the point it is at without --sync", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 640, y: 400 });
    expect(fake.calls.map((call) => [call.command, ...call.args])).toEqual([["xdotool", "getmouselocation", "--shell"], ["xdotool", "mousemove", "640", "400"]]);
  });

  it("keeps --sync for a move to another point", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 100, y: 200 });
    expect(inputs(fake)).toEqual([["mousemove", "--sync", "100", "200"]]);
  });

  it("sends a second move to the same point and a click there without --sync, with no read after the first while no viewer is open", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 300, y: 300 });
    await desktop.perform({ type: "move", x: 300, y: 300 });
    await desktop.perform({ type: "click", x: 300, y: 300, button: "left", clicks: 1 });
    await desktop.perform({ type: "key", keys: "Return" });
    await desktop.perform({ type: "click", x: 300, y: 300, button: "right", clicks: 1 });
    await desktop.perform({ type: "move", x: 310, y: 300 });
    expect(inputs(fake)).toEqual([
      ["mousemove", "--sync", "300", "300"],
      ["mousemove", "300", "300"],
      ["mousemove", "300", "300", "click", "--repeat", "1", "--delay", "80", "1"],
      ["key", "--clearmodifiers", "--delay", "40", "--", "Return"],
      ["mousemove", "300", "300", "click", "--repeat", "1", "--delay", "80", "3"],
      ["mousemove", "--sync", "310", "300"]
    ]);
    expect(reads(fake)).toBe(1);
  });

  it("captures the input of performAndCapture, not the read: a move to the current point goes without --sync and returns the frame", async () => {
    const { desktop, fake } = await started({ viewer: true });
    await desktop.openViewer!();
    fake.pointer = { x: 70, y: 80 };
    const frame = await desktop.performAndCapture({ type: "move", x: 70, y: 80 });
    expect(Array.from(frame)).toEqual(Array.from(TEST_PNG));
    expect(fake.calls.map((call) => call.command)).toEqual(["xdotool", "sh"]);
    expect(fake.calls[0]!.args).toEqual(["getmouselocation", "--shell"]);
    expect(fake.calls[1]!.args.slice(1)).toEqual([INPUT_AND_CAPTURE, "omega-desktop-input", "/tmp/omega-screen.png", "mousemove", "70", "80"]);
  });

  it("runs performAndCapture to where the pointer is right after start as one command without --sync, after one read", async () => {
    const { desktop, fake } = await started();
    await desktop.performAndCapture({ type: "move", x: 640, y: 400 });
    expect(fake.calls.map((call) => call.command)).toEqual(["xdotool", "sh"]);
    expect(fake.calls[0]!.args).toEqual(["getmouselocation", "--shell"]);
    expect(fake.calls[1]!.args.slice(4)).toEqual(["mousemove", "640", "400"]);
  });

  it("reads the pointer before each pointer action while a viewer is open, since the person may have moved it", async () => {
    const { desktop, fake } = await started({ viewer: true });
    await desktop.perform({ type: "move", x: 100, y: 100 });
    const viewer = await desktop.openViewer!();
    fake.pointer = { x: 70, y: 80 };
    await desktop.perform({ type: "move", x: 70, y: 80 });
    fake.pointer = { x: 90, y: 90 };
    await desktop.perform({ type: "move", x: 70, y: 80 });
    await viewer.close();
    fake.pointer = { x: 5, y: 5 };
    await desktop.perform({ type: "move", x: 5, y: 5 });
    expect(inputs(fake)).toEqual([
      ["mousemove", "--sync", "100", "100"],
      ["mousemove", "70", "80"],
      ["mousemove", "--sync", "70", "80"],
      ["mousemove", "5", "5"]
    ]);
    expect(reads(fake)).toBe(4);
  });

  it("reads the pointer again after a pointer command failed", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 10, y: 10 });
    fake.failMove = true;
    await expect(desktop.perform({ type: "move", x: 100, y: 100 })).rejects.toThrow(/failed \(exit 1\)/);
    await desktop.perform({ type: "move", x: 10, y: 10 });
    expect(inputs(fake).at(-1)).toEqual(["mousemove", "10", "10"]);
    expect(reads(fake)).toBe(2);
  });

  it("keeps the pointer known after a failed command that does not move it: no read follows", async () => {
    const { desktop, fake } = await started();
    await desktop.perform({ type: "move", x: 10, y: 10 });
    fake.failDown = true;
    await expect(desktop.perform({ type: "left_mouse_down" })).rejects.toThrow(/failed \(exit 1\)/);
    await desktop.perform({ type: "move", x: 10, y: 10 });
    expect(inputs(fake).at(-1)).toEqual(["mousemove", "10", "10"]);
    expect(reads(fake)).toBe(1);
  });

  it("keeps --sync when the pointer read fails, without blocking input", async () => {
    const { desktop, fake } = await started({ viewer: true });
    await desktop.openViewer!();
    fake.readFails = true;
    await desktop.perform({ type: "move", x: 640, y: 400 });
    expect(inputs(fake)).toEqual([["mousemove", "--sync", "640", "400"]]);
    expect(unconfirmed(desktop)).toBe(false);
    await desktop.perform({ type: "key", keys: "Return" });
    expect(unconfirmed(desktop)).toBe(false);
  });
});
