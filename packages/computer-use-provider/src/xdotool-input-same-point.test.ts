/**
 * A pointer action whose target is already the pointer's point must not send `mousemove --sync`:
 * xdotool's --sync waits for the pointer to move, so a move to the point it is at stalls until
 * xdotool's own timeout (~15 s). These unit tests use stand-in runners and executors; no Docker.
 */
import { describe, expect, it, vi } from "vitest";

import type { ComputerAction, ComputerPoint, ComputerScreen } from "./actions.js";
import type { CommandOptions, CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { exitLeavesInputKnown, InputReleases, isInputRelease, performXdotoolInput, rejectionLeavesInputKnown } from "./xdotool-input.js";

const SCREEN: ComputerScreen = { width: 1280, height: 800 };

type Locate = () => Promise<ComputerPoint>;
// The sixth parameter is the fix's interface; call through a widened signature so this file runs against either version.
const perform = performXdotoolInput as unknown as (
  input: ComputerAction, screen: ComputerScreen, run: (args: readonly string[], timeoutMs?: number) => Promise<unknown>,
  releases: InputReleases, signal?: AbortSignal, locate?: Locate
) => Promise<void>;

async function sent(action: ComputerAction, locate?: Locate): Promise<string[][]> {
  const calls: string[][] = [];
  await perform(action, SCREEN, async (args) => { calls.push([...args]); }, new InputReleases(), undefined, locate);
  return calls;
}

const at = (point: ComputerPoint): Locate => async () => point;

function location(point: ComputerPoint): string {
  return `X=${point.x}\nY=${point.y}\nSCREEN=0\nWINDOW=4194305\n`;
}

/** The `mousemove` steps of a chained command, each as its arguments up to the coordinates. */
function moves(args: readonly string[]): string[][] {
  const steps: string[][] = [];
  args.forEach((arg, i) => {
    if (arg !== "mousemove") return;
    steps.push(args[i + 1] === "--sync" ? args.slice(i, i + 4) : args.slice(i, i + 3));
  });
  return steps;
}

describe("performXdotoolInput at the pointer's own point", () => {
  it("A: a move to the point the pointer is at is sent without --sync", async () => {
    expect(await sent({ type: "move", x: 100, y: 200 }, at({ x: 100, y: 200 }))).toEqual([["mousemove", "100", "200"]]);
  });

  it("B: a click at the pointer's own point moves without --sync, then clicks", async () => {
    const calls = await sent({ type: "click", x: 100, y: 200, button: "left", clicks: 1 }, at({ x: 100, y: 200 }));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(0, 4)).toEqual(["mousemove", "100", "200", "click"]);
    expect(calls[0]).not.toContain("--sync");
  });

  it("B: a scroll at the pointer's own point moves without --sync", async () => {
    const calls = await sent({ type: "scroll", x: 100, y: 200, direction: "down", amount: 3 }, at({ x: 100, y: 200 }));
    expect(calls[0]!.slice(0, 4)).toEqual(["mousemove", "100", "200", "click"]);
    expect(calls[0]).not.toContain("--sync");
  });

  it("B: a left_mouse_down at the pointer's own point moves without --sync, presses, and still releases", async () => {
    const calls = await sent({ type: "left_mouse_down", x: 100, y: 200 } as ComputerAction, at({ x: 100, y: 200 }));
    expect(calls).toEqual([["mousemove", "100", "200"], ["mousedown", "1"], ["mouseup", "1"]]);
  });

  it("C: a move to another point than the pointer's keeps --sync", async () => {
    expect(await sent({ type: "move", x: 100, y: 200 }, at({ x: 101, y: 200 }))).toEqual([["mousemove", "--sync", "100", "200"]]);
  });

  it("C: a move with no locate keeps --sync", async () => {
    expect(await sent({ type: "move", x: 100, y: 200 })).toEqual([["mousemove", "--sync", "100", "200"]]);
  });

  it("C: a move whose locate rejects keeps --sync and still runs", async () => {
    const locate: Locate = () => Promise.reject(new Error("getmouselocation failed"));
    expect(await sent({ type: "move", x: 100, y: 200 }, locate)).toEqual([["mousemove", "--sync", "100", "200"]]);
  });

  it("D: locate is called exactly once for each pointer action with a leading move", async () => {
    const actions: ComputerAction[] = [
      { type: "move", x: 100, y: 200 },
      { type: "click", x: 100, y: 200, button: "left", clicks: 2 },
      { type: "scroll", x: 100, y: 200, direction: "up", amount: 1 },
      { type: "drag", from: { x: 10, y: 10 }, to: { x: 50, y: 60 }, button: "left" },
      { type: "left_mouse_down", x: 100, y: 200 } as ComputerAction
    ];
    for (const action of actions) {
      const locate = vi.fn(at({ x: 100, y: 200 }));
      await sent(action, locate);
      expect(locate, action.type).toHaveBeenCalledTimes(1);
    }
  });

  it("D: locate is not called for key or type actions", async () => {
    const locate = vi.fn(at({ x: 100, y: 200 }));
    await sent({ type: "key", keys: "ctrl+a" }, locate);
    await sent({ type: "type", text: "hello" }, locate);
    expect(locate).not.toHaveBeenCalled();
  });

  it("E: a drag from a point to itself syncs only its first move; the repeated steps go without --sync", async () => {
    const calls = await sent({ type: "drag", from: { x: 10, y: 10 }, to: { x: 10, y: 10 }, button: "left" });
    expect(calls).toHaveLength(1);
    expect(moves(calls[0]!)).toEqual([
      ["mousemove", "--sync", "10", "10"],
      ["mousemove", "10", "10"],
      ["mousemove", "10", "10"]
    ]);
    expect(calls[0]!.slice(-2)).toEqual(["mouseup", "1"]);
  });

  it("E: a one-pixel vertical drag syncs each new point and sends the rounded repeat without --sync", async () => {
    // Steps round to y=11 twice (10.5 -> 11, then 11).
    const calls = await sent({ type: "drag", from: { x: 10, y: 10 }, to: { x: 10, y: 11 }, button: "left" });
    expect(moves(calls[0]!)).toEqual([
      ["mousemove", "--sync", "10", "10"],
      ["mousemove", "--sync", "10", "11"],
      ["mousemove", "10", "11"]
    ]);
  });

  it("E: a drag through distinct points keeps --sync on every step", async () => {
    const calls = await sent({ type: "drag", from: { x: 10, y: 10 }, to: { x: 50, y: 60 }, button: "left" });
    expect(moves(calls[0]!)).toEqual([
      ["mousemove", "--sync", "10", "10"],
      ["mousemove", "--sync", "30", "35"],
      ["mousemove", "--sync", "50", "60"]
    ]);
  });
});

/** A Docker stand-in: per-action `docker exec`, with getmouselocation answered from `pointer`. */
function dockerStandIn(pointer: { at: ComputerPoint }, fail?: (argv: readonly string[]) => boolean) {
  const calls: (readonly string[])[] = [];
  const runner: CommandRunner = async (argv: readonly string[], _options: CommandOptions): Promise<CommandResult> => {
    calls.push(argv);
    const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    if (argv.includes("getmouselocation")) return { ...ok, stdout: new TextEncoder().encode(location(pointer.at)) };
    if (fail?.(argv)) return { ...ok, code: 1, stderr: "xdotool: failed" };
    return ok;
  };
  const desktop = new DockerDesktop({ name: "omega-cu-same-point", runner, readyPollMs: 1, inputSession: false });
  const reads = () => calls.filter(argv => argv.includes("getmouselocation"));
  const pointerCommands = () => calls.filter(argv => argv.includes("mousemove")).map(argv => argv.slice(argv.indexOf("/usr/bin/xdotool") + 1));
  return { desktop, calls, reads, pointerCommands };
}

describe("DockerDesktop tracks the pointer's point", () => {
  it("F: the first move after start reads the pointer once, and a move to that point goes without --sync", async () => {
    const pointer = { at: { x: 100, y: 200 } };
    const docker = dockerStandIn(pointer);
    await docker.desktop.start();
    await docker.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(docker.reads()).toEqual([["docker", "exec", "omega-cu-same-point", "/usr/bin/xdotool", "getmouselocation", "--shell"]]);
    expect(docker.pointerCommands()).toEqual([["mousemove", "100", "200"]]);
  });

  it("F: a second move to the same point sends no further read and no --sync", async () => {
    const pointer = { at: { x: 5, y: 5 } };
    const docker = dockerStandIn(pointer);
    await docker.desktop.start();
    await docker.desktop.perform({ type: "move", x: 100, y: 200 });
    pointer.at = { x: 100, y: 200 };
    await docker.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(docker.reads()).toHaveLength(1);
    expect(docker.pointerCommands()).toEqual([["mousemove", "--sync", "100", "200"], ["mousemove", "100", "200"]]);
  });

  it("F: a move elsewhere after a known point keeps --sync and sends no read", async () => {
    const pointer = { at: { x: 100, y: 200 } };
    const docker = dockerStandIn(pointer);
    await docker.desktop.start();
    await docker.desktop.perform({ type: "move", x: 100, y: 200 });
    await docker.desktop.perform({ type: "move", x: 300, y: 400 });
    expect(docker.reads()).toHaveLength(1);
    expect(docker.pointerCommands()).toEqual([["mousemove", "100", "200"], ["mousemove", "--sync", "300", "400"]]);
  });

  it("H: after a failed pointer command the next pointer action reads the pointer again", async () => {
    const pointer = { at: { x: 5, y: 5 } };
    let failNext = false;
    const docker = dockerStandIn(pointer, argv => argv.includes("mousemove") && failNext);
    await docker.desktop.start();
    await docker.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(docker.reads()).toHaveLength(1);
    failNext = true;
    await expect(docker.desktop.perform({ type: "move", x: 300, y: 400 })).rejects.toThrow();
    failNext = false;
    pointer.at = { x: 300, y: 400 };
    await docker.desktop.perform({ type: "move", x: 300, y: 400 });
    expect(docker.reads()).toHaveLength(2);
    expect(docker.pointerCommands().at(-1)).toEqual(["mousemove", "300", "400"]);
  });
});

/** A sandbox stand-in executor: getmouselocation is answered from `pointer`. */
function sandboxStandIn(pointer: { at: ComputerPoint }, fail?: (command: string, args: readonly string[]) => boolean) {
  const calls: { command: string; args: string[] }[] = [];
  const exec: SandboxExec = async (command, args) => {
    calls.push({ command, args: [...args] });
    const ok = { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return { ...ok, stdout: new TextEncoder().encode("1280 800\n") };
    if (command === "xdotool" && args[0] === "getmouselocation") return { ...ok, stdout: new TextEncoder().encode(location(pointer.at)) };
    if (fail?.(command, args)) return { ...ok, exitCode: 1, stderr: "xdotool: failed" };
    return ok;
  };
  const desktop = new SandboxComputerDesktop({ exec });
  const reads = () => calls.filter(call => call.command === "xdotool" && call.args[0] === "getmouselocation");
  const pointerCommands = () => calls.filter(call => call.command === "xdotool" && call.args.includes("mousemove")).map(call => call.args);
  return { desktop, calls, reads, pointerCommands };
}

describe("SandboxComputerDesktop tracks the pointer's point", () => {
  it("G: the first move after start reads the pointer once, and a move to that point goes without --sync", async () => {
    const pointer = { at: { x: 100, y: 200 } };
    const sandbox = sandboxStandIn(pointer);
    await sandbox.desktop.start();
    await sandbox.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(sandbox.reads()).toEqual([{ command: "xdotool", args: ["getmouselocation", "--shell"] }]);
    expect(sandbox.pointerCommands()).toEqual([["mousemove", "100", "200"]]);
  });

  it("G: a second move to the same point sends no further read and no --sync", async () => {
    const pointer = { at: { x: 5, y: 5 } };
    const sandbox = sandboxStandIn(pointer);
    await sandbox.desktop.start();
    await sandbox.desktop.perform({ type: "move", x: 100, y: 200 });
    pointer.at = { x: 100, y: 200 };
    await sandbox.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(sandbox.reads()).toHaveLength(1);
    expect(sandbox.pointerCommands()).toEqual([["mousemove", "--sync", "100", "200"], ["mousemove", "100", "200"]]);
  });

  it("G: a click at the pointer's known point goes without --sync and sends no further read", async () => {
    const pointer = { at: { x: 100, y: 200 } };
    const sandbox = sandboxStandIn(pointer);
    await sandbox.desktop.start();
    await sandbox.desktop.perform({ type: "move", x: 100, y: 200 });
    await sandbox.desktop.perform({ type: "click", x: 100, y: 200, button: "left", clicks: 1 });
    expect(sandbox.reads()).toHaveLength(1);
    const click = sandbox.pointerCommands().at(-1)!;
    expect(click.slice(0, 4)).toEqual(["mousemove", "100", "200", "click"]);
    expect(click).not.toContain("--sync");
  });

  it("G: a move elsewhere after a known point keeps --sync and sends no read", async () => {
    const pointer = { at: { x: 100, y: 200 } };
    const sandbox = sandboxStandIn(pointer);
    await sandbox.desktop.start();
    await sandbox.desktop.perform({ type: "move", x: 100, y: 200 });
    await sandbox.desktop.perform({ type: "move", x: 300, y: 400 });
    expect(sandbox.reads()).toHaveLength(1);
    expect(sandbox.pointerCommands()).toEqual([["mousemove", "100", "200"], ["mousemove", "--sync", "300", "400"]]);
  });

  it("H: after a failed pointer command the next pointer action reads the pointer again", async () => {
    const pointer = { at: { x: 5, y: 5 } };
    let failNext = false;
    const sandbox = sandboxStandIn(pointer, (command, args) => command === "xdotool" && args.includes("mousemove") && failNext);
    await sandbox.desktop.start();
    await sandbox.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(sandbox.reads()).toHaveLength(1);
    failNext = true;
    await expect(sandbox.desktop.perform({ type: "move", x: 300, y: 400 })).rejects.toThrow();
    failNext = false;
    pointer.at = { x: 300, y: 400 };
    await sandbox.desktop.perform({ type: "move", x: 300, y: 400 });
    expect(sandbox.reads()).toHaveLength(2);
    expect(sandbox.pointerCommands().at(-1)).toEqual(["mousemove", "300", "400"]);
  });
});

describe("SandboxComputerDesktop reads the pointer around a viewer", () => {
  function viewerStandIn(pointer: { at: ComputerPoint }) {
    let hold: Promise<void> | undefined;
    const calls: { command: string; args: string[] }[] = [];
    const exec: SandboxExec = async (command, args) => {
      calls.push({ command, args: [...args] });
      const ok = { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
      if (command === "xdotool" && args[0] === "getdisplaygeometry") return { ...ok, stdout: new TextEncoder().encode("1280 800\n") };
      if (command === "xdotool" && args[0] === "getmouselocation") return { ...ok, stdout: new TextEncoder().encode(location(pointer.at)) };
      if (command === "xdotool" && args.includes("mousemove") && hold !== undefined) await hold;
      return ok;
    };
    const viewer = async () => ({ host: "127.0.0.1", port: 5900, password: "pw", close: async () => {} }) as unknown as ComputerViewerEndpoint;
    const desktop = new SandboxComputerDesktop({ exec, viewer });
    const reads = () => calls.filter(call => call.command === "xdotool" && call.args[0] === "getmouselocation").length;
    const pointerCommands = () => calls.filter(call => call.command === "xdotool" && call.args.includes("mousemove")).map(call => call.args);
    return { desktop, reads, pointerCommands, holdMoves: (until: Promise<void>) => { hold = until; }, releaseHold: () => { hold = undefined; } };
  }

  it("reads the pointer on every pointer action while a viewer is open, and once again after it closes", async () => {
    const pointer = { at: { x: 100, y: 200 } };
    const run = viewerStandIn(pointer);
    await run.desktop.start();
    await run.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(run.reads()).toBe(1);
    const endpoint = await run.desktop.openViewer!();
    await run.desktop.perform({ type: "move", x: 100, y: 200 });
    await run.desktop.perform({ type: "move", x: 100, y: 200 });
    expect(run.reads()).toBe(3);
    await endpoint.close();
    pointer.at = { x: 50, y: 60 };
    await run.desktop.perform({ type: "move", x: 50, y: 60 });
    await run.desktop.perform({ type: "move", x: 50, y: 60 });
    expect(run.reads()).toBe(4);
    expect(run.pointerCommands().slice(-2)).toEqual([["mousemove", "50", "60"], ["mousemove", "50", "60"]]);
  });

  it("a move still in flight when the viewer closes does not leave its point known", async () => {
    const pointer = { at: { x: 5, y: 5 } };
    const run = viewerStandIn(pointer);
    await run.desktop.start();
    const endpoint = await run.desktop.openViewer!();
    let letGo!: () => void;
    run.holdMoves(new Promise<void>(resolve => { letGo = resolve; }));
    const moving = run.desktop.perform({ type: "move", x: 100, y: 200 });
    await new Promise(resolve => setTimeout(resolve, 0));
    await endpoint.close();
    // The person left the pointer elsewhere in the viewer before it closed.
    pointer.at = { x: 300, y: 400 };
    letGo();
    run.releaseHold();
    await moving;
    const before = run.reads();
    await run.desktop.perform({ type: "move", x: 300, y: 400 });
    expect(run.reads()).toBe(before + 1);
    expect(run.pointerCommands().at(-1)).toEqual(["mousemove", "300", "400"]);
  });
});

/**
 * `xdotool mousemove --sync X Y` waits for the pointer to move; to the point it is already at it waits out xdotool's own sync
 * timeout (about 15 s on the desktop image). Given a way to read the pointer, a pointer action to the current point sends its
 * move without `--sync`; to any other point, or when the pointer cannot be read, the move keeps `--sync`.
 */
const screen = SCREEN;

function harness(at: ComputerPoint | Error | undefined) {
  const sent: string[][] = [];
  const order: string[] = [];
  let located = 0;
  const run = async (args: readonly string[]) => { sent.push([...args]); order.push(args[0]!); };
  const locate = at === undefined ? undefined : async () => {
    located += 1;
    order.push("locate");
    if (at instanceof Error) throw at;
    return at;
  };
  const perform = (action: ComputerAction) => performXdotoolInput(action, screen, run, new InputReleases(), undefined, locate);
  return { sent, order, perform, located: () => located };
}

const here = { x: 640, y: 400 };

describe("a pointer action to where the pointer already is", () => {
  it("moves without --sync", async () => {
    const h = harness(here);
    await h.perform({ type: "move", x: 640, y: 400 });
    expect(h.sent).toEqual([["mousemove", "640", "400"]]);
    expect(h.located()).toBe(1);
  });

  it("clicks without --sync on the move, with the move and the click still one command", async () => {
    const h = harness(here);
    await h.perform({ type: "click", x: 640, y: 400, button: "left", clicks: 2 });
    expect(h.sent).toEqual([["mousemove", "640", "400", "click", "--repeat", "2", "--delay", "80", "1"]]);
  });

  it("reads the pointer after the modifiers are down, then clicks without --sync, then releases them", async () => {
    const h = harness(here);
    await h.perform({ type: "click", x: 640, y: 400, button: "right", clicks: 1, modifiers: ["shift"] });
    expect(h.sent).toEqual([
      ["keydown", "--", "shift"],
      ["mousemove", "640", "400", "click", "--repeat", "1", "--delay", "80", "3"],
      ["keyup", "--", "shift"]
    ]);
    expect(h.order).toEqual(["keydown", "locate", "mousemove", "keyup"]);
  });

  it("scrolls without --sync", async () => {
    const h = harness(here);
    await h.perform({ type: "scroll", x: 640, y: 400, direction: "down", amount: 3 });
    expect(h.sent).toEqual([["mousemove", "640", "400", "click", "--repeat", "3", "--delay", "40", "5"]]);
  });

  it("presses and releases the left button there without --sync", async () => {
    const h = harness(here);
    await h.perform({ type: "left_mouse_down", x: 640, y: 400 });
    await h.perform({ type: "left_mouse_up", x: 640, y: 400 });
    // A down is action-scoped: its release follows it.
    expect(h.sent).toEqual([["mousemove", "640", "400"], ["mousedown", "1"], ["mouseup", "1"], ["mousemove", "640", "400"], ["mouseup", "1"]]);
  });

  it("drags from there without --sync on the first move and keeps --sync on the steps that go elsewhere", async () => {
    const h = harness(here);
    await h.perform({ type: "drag", from: { x: 640, y: 400 }, to: { x: 700, y: 500 }, button: "left" });
    expect(h.sent).toEqual([[
      "mousemove", "640", "400", "mousedown", "1", "sleep", "0.05",
      "mousemove", "--sync", "670", "450", "sleep", "0.05",
      "mousemove", "--sync", "700", "500", "sleep", "0.05",
      "mouseup", "1"
    ]]);
  });
});

describe("a pointer action to another point", () => {
  it("keeps --sync on a move, a click, a scroll, a button press and a drag", async () => {
    const h = harness({ x: 1, y: 2 });
    await h.perform({ type: "move", x: 640, y: 400 });
    await h.perform({ type: "click", x: 640, y: 400, button: "left", clicks: 1 });
    await h.perform({ type: "scroll", x: 640, y: 400, direction: "up", amount: 1 });
    await h.perform({ type: "left_mouse_down", x: 640, y: 400 });
    await h.perform({ type: "drag", from: { x: 640, y: 400 }, to: { x: 700, y: 500 }, button: "left" });
    expect(h.sent.filter(args => args[0] === "mousemove").map(args => args.slice(0, 4))).toEqual(
      Array.from({ length: 5 }, () => ["mousemove", "--sync", "640", "400"])
    );
  });

  it("keeps --sync when the pointer cannot be read, or no way to read it is given", async () => {
    for (const at of [new Error("getmouselocation failed"), undefined]) {
      const h = harness(at);
      await h.perform({ type: "move", x: 640, y: 400 });
      await h.perform({ type: "click", x: 640, y: 400, button: "left", clicks: 1 });
      expect(h.sent.map(args => args.slice(0, 4))).toEqual([["mousemove", "--sync", "640", "400"], ["mousemove", "--sync", "640", "400"]]);
    }
  });

  it("does not read the pointer for an action that does not move it", async () => {
    const h = harness(here);
    await h.perform({ type: "key", keys: "Return" });
    await h.perform({ type: "type", text: "hi" });
    await h.perform({ type: "left_mouse_down" });
    await h.perform({ type: "left_mouse_up" });
    expect(h.located()).toBe(0);
  });

  it("sends a drag step that repeats the point the chain just reached without --sync (a drag of 0 or 1 px)", async () => {
    const h = harness({ x: 1, y: 2 });
    await h.perform({ type: "drag", from: { x: 10, y: 10 }, to: { x: 10, y: 10 }, button: "left" });
    await h.perform({ type: "drag", from: { x: 10, y: 10 }, to: { x: 11, y: 10 }, button: "middle" });
    expect(h.sent).toEqual([
      ["mousemove", "--sync", "10", "10", "mousedown", "1", "sleep", "0.05", "mousemove", "10", "10", "sleep", "0.05", "mousemove", "10", "10", "sleep", "0.05", "mouseup", "1"],
      ["mousemove", "--sync", "10", "10", "mousedown", "2", "sleep", "0.05", "mousemove", "--sync", "11", "10", "sleep", "0.05", "mousemove", "11", "10", "sleep", "0.05", "mouseup", "2"]
    ]);
  });
});

describe("the input classification of a move without --sync", () => {
  it("counts a pure move with or without --sync as leaving input known, and nothing else that moves", () => {
    expect(rejectionLeavesInputKnown(["mousemove", "640", "400"])).toBe(true);
    expect(rejectionLeavesInputKnown(["mousemove", "--sync", "640", "400"])).toBe(true);
    expect(exitLeavesInputKnown(["mousemove", "640", "400"])).toBe(true);
    for (const args of [["mousemove", "640"], ["mousemove", "x", "400"], ["mousemove", "640", "400", "click", "1"], ["mousemove", "--sync", "640"], ["mousemove", "--window", "1", "2"]]) {
      expect(rejectionLeavesInputKnown(args)).toBe(false);
    }
    expect(exitLeavesInputKnown(["mousemove", "640", "400", "click", "--repeat", "1", "--delay", "80", "1"])).toBe(false);
    expect(isInputRelease(["mousemove", "640", "400"])).toBe(false);
  });

  it("still counts a drag chain that starts without --sync as guarded", () => {
    const chain = ["mousemove", "640", "400", "mousedown", "1", "sleep", "0.05", "mousemove", "--sync", "670", "450", "sleep", "0.05", "mousemove", "700", "500", "sleep", "0.05", "mouseup", "1"];
    expect(exitLeavesInputKnown(chain)).toBe(true);
    expect(rejectionLeavesInputKnown(chain)).toBe(false);
  });
});
