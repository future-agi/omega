import { describe, expect, it } from "vitest";

import { INPUT_AND_CAPTURE, SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { isAppLookup, TEST_PNG } from "./test-desktop.test-support.js";

/**
 * A sandbox desktop attaches to a display it did not start, so the pointer may be anywhere when it starts (another program, an earlier
 * run, a person moved it). `xdotool mousemove --sync X Y` to the point the pointer is already at waits out xdotool's sync timeout (about
 * 15 s), so the desktop does not assume the pointer at the screen's centre: the first pointer action after a start reads the pointer once
 * (`xdotool getmouselocation --shell`), and a move to the point it read goes without `--sync`. Stopping detaches, and anything may move the
 * pointer before the next start, so each start reads it again.
 */
type ExecResult = Awaited<ReturnType<SandboxExec>>;
interface Call { readonly command: string; readonly args: readonly string[] }

function sandbox(pointer: { x: number; y: number }): { desktop: SandboxComputerDesktop; calls: Call[]; pointer: { x: number; y: number } } {
  const state = { pointer, calls: [] as Call[] };
  const ok: ExecResult = { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
  const follow = (args: readonly string[]) => {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== "mousemove") continue;
      const at = args[i + 1] === "--sync" ? i + 2 : i + 1;
      state.pointer = { x: Number(args[at]), y: Number(args[at + 1]) };
    }
  };
  const exec: SandboxExec = async (command, args) => {
    if (isAppLookup(args)) return ok;
    state.calls.push({ command, args: [...args] });
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return { ...ok, stdout: new TextEncoder().encode("1280 800\n") };
    if (command === "xdotool" && args[0] === "getmouselocation") return { ...ok, stdout: new TextEncoder().encode(`X=${state.pointer.x}\nY=${state.pointer.y}\nSCREEN=0\nWINDOW=1\n`) };
    if (command === "xdotool") follow(args);
    if (command === "sh" && args[1] === INPUT_AND_CAPTURE) { follow(args.slice(4)); return { ...ok, stdout: TEST_PNG }; }
    return ok;
  };
  const desktop = new SandboxComputerDesktop({ exec });
  return Object.assign(state, { desktop }) as { desktop: SandboxComputerDesktop; calls: Call[]; pointer: { x: number; y: number } };
}

const commands = (calls: readonly Call[]) => calls.filter((call) => call.args[0] !== "getdisplaygeometry").map((call) => [call.command, ...call.args]);

describe("a sandbox desktop attached with the pointer away from the screen's centre", () => {
  it("reads the pointer once at the first pointer action and clicks at the point it is at without --sync", async () => {
    const fake = sandbox({ x: 100, y: 200 });
    await fake.desktop.start();
    await fake.desktop.perform({ type: "click", x: 100, y: 200, button: "left", clicks: 1 });
    await fake.desktop.perform({ type: "click", x: 100, y: 200, button: "left", clicks: 1 });
    expect(commands(fake.calls)).toEqual([
      ["xdotool", "getmouselocation", "--shell"],
      ["xdotool", "mousemove", "100", "200", "click", "--repeat", "1", "--delay", "80", "1"],
      ["xdotool", "mousemove", "100", "200", "click", "--repeat", "1", "--delay", "80", "1"]
    ]);
  });

  it("keeps --sync for a move to the screen's centre when the pointer is elsewhere", async () => {
    const fake = sandbox({ x: 100, y: 200 });
    await fake.desktop.start();
    await fake.desktop.perform({ type: "move", x: 640, y: 400 });
    expect(commands(fake.calls)).toEqual([
      ["xdotool", "getmouselocation", "--shell"],
      ["xdotool", "mousemove", "--sync", "640", "400"]
    ]);
  });

  it("captures the move of performAndCapture to the point it read as one command without --sync", async () => {
    const fake = sandbox({ x: 7, y: 9 });
    await fake.desktop.start();
    const frame = await fake.desktop.performAndCapture({ type: "move", x: 7, y: 9 });
    expect(Array.from(frame)).toEqual(Array.from(TEST_PNG));
    expect(commands(fake.calls).map((call) => call.slice(0, 2))).toEqual([["xdotool", "getmouselocation"], ["sh", "-c"]]);
    expect(fake.calls.at(-1)!.args.slice(4)).toEqual(["mousemove", "7", "9"]);
  });

  it("reads the pointer again after a restart, since it may have moved while the desktop was detached", async () => {
    const fake = sandbox({ x: 640, y: 400 });
    await fake.desktop.start();
    await fake.desktop.perform({ type: "move", x: 300, y: 300 });
    await fake.desktop.stop();
    fake.pointer = { x: 20, y: 30 };
    await fake.desktop.start();
    fake.calls.length = 0;
    await fake.desktop.perform({ type: "move", x: 20, y: 30 });
    expect(commands(fake.calls)).toEqual([
      ["xdotool", "getmouselocation", "--shell"],
      ["xdotool", "mousemove", "20", "30"]
    ]);
  });
});
