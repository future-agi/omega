import { describe, expect, it } from "vitest";

import type { ComputerAction } from "./actions.js";
import { ComputerDesktopError } from "./desktop-error.js";
import * as machine from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { TEST_PNG } from "./test-desktop.test-support.js";

/**
 * While the person holds control in the browser viewer, the agent's desktop input is refused before it reaches the desktop;
 * after Hand back it runs again. Screenshots and the cursor position stay open to the agent the whole time.
 */
type ExecResult = Awaited<ReturnType<SandboxExec>>;
type InputAction = Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>;
interface Call { readonly command: string; readonly args: readonly string[] }

const MESSAGE = "The person has control of the desktop in the viewer. Wait for Hand back, then try again.";
const guard = (machine as unknown as {
  guardInputWhilePersonInControl: (desktop: SandboxComputerDesktop, personInControl: () => boolean) => void;
}).guardInputWhilePersonInControl;

const click: InputAction = { type: "click", x: 10, y: 10, button: "left", clicks: 1 };
const key: InputAction = { type: "key", keys: "Return" };
const hold: InputAction = { type: "hold_key", key: "Return", duration: 0.05 };
const openApp: InputAction = { type: "open_app", app: "terminal" };

/** A started desktop over an exec that answers like a desktop and records every command it is given. */
async function started(): Promise<{ desktop: SandboxComputerDesktop; calls: Call[] }> {
  const calls: Call[] = [];
  const exec: SandboxExec = async (command, args): Promise<ExecResult> => {
    calls.push({ command, args: [...args] });
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
    if (command === "xdotool" && args[0] === "getmouselocation") return { exitCode: 0, stdout: new TextEncoder().encode("X=5\nY=6\nSCREEN=0\nWINDOW=1\n"), stderr: "" };
    if (command === "cat" || command === "sh") return { exitCode: 0, stdout: TEST_PNG, stderr: "" };
    return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
  };
  const desktop = new SandboxComputerDesktop({ exec });
  await desktop.start();
  calls.length = 0;
  return { desktop, calls };
}

const unconfirmed = (desktop: SandboxComputerDesktop) => (desktop as unknown as { unconfirmedInput: boolean }).unconfirmedInput;
/** Whether any recorded command carries input: an xdotool command other than a read, or a combined input-and-capture. */
const inputCalls = (calls: readonly Call[]) => calls.filter(call => call.command === "sh" || (call.command === "xdotool" && call.args[0] !== "getmouselocation" && call.args[0] !== "getdisplaygeometry"));

/** Runs `step` so a synchronous throw and a rejection both arrive as a rejection. */
const attempt = <T>(step: () => Promise<T>): Promise<T> => (async () => step())();

async function expectRefused(step: () => Promise<unknown>): Promise<void> {
  const error = await attempt(step).then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ComputerDesktopError);
  expect((error as ComputerDesktopError).reason).toBe("person_in_control");
  expect((error as ComputerDesktopError).message).toBe(MESSAGE);
  expect((error as ComputerDesktopError).name).toBe("ComputerDesktopError");
}

describe("desktop input while the person is in control", () => {
  it("is exported from the machine desktop module as a function", () => {
    expect(typeof guard).toBe("function");
  });

  it("refuses perform with the person_in_control reason before any command reaches the desktop", async () => {
    const run = await started();
    guard(run.desktop, () => true);
    await expectRefused(() => run.desktop.perform(click));
    expect(run.calls).toEqual([]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("refuses perform of every kind of input, not only clicks", async () => {
    const run = await started();
    guard(run.desktop, () => true);
    for (const action of [key, hold, openApp, { type: "move", x: 1, y: 2 } as InputAction, { type: "type", text: "secret" } as InputAction]) {
      await expectRefused(() => run.desktop.perform(action));
    }
    expect(run.calls).toEqual([]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("refuses performAndCapture of an action that runs as one input-and-capture command", async () => {
    const run = await started();
    guard(run.desktop, () => true);
    await expectRefused(() => run.desktop.performAndCapture(click));
    await expectRefused(() => run.desktop.performAndCapture(key));
    expect(run.calls).toEqual([]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("refuses performAndCapture of an action that runs as input and then a screenshot", async () => {
    const run = await started();
    guard(run.desktop, () => true);
    await expectRefused(() => run.desktop.performAndCapture(hold));
    await expectRefused(() => run.desktop.performAndCapture(openApp));
    expect(run.calls).toEqual([]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("still takes screenshots and reads the cursor position while the person is in control", async () => {
    const run = await started();
    guard(run.desktop, () => true);
    expect(Array.from(await run.desktop.screenshot())).toEqual(Array.from(TEST_PNG));
    expect(await run.desktop.cursorPosition()).toEqual({ x: 5, y: 6 });
    expect(run.calls.map(call => call.command)).toEqual(["scrot", "cat", "xdotool"]);
    expect(inputCalls(run.calls)).toEqual([]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("runs perform and performAndCapture again once the person hands back", async () => {
    const run = await started();
    let personInControl = true;
    guard(run.desktop, () => personInControl);
    await expectRefused(() => run.desktop.perform(click));
    expect(run.calls).toEqual([]);

    personInControl = false;
    await expect(run.desktop.perform(click)).resolves.toBeUndefined();
    // The pointer is unknown after a start: the first pointer action reads it, then clicks.
    expect(run.calls).toHaveLength(2);
    expect(run.calls[0]!.args).toEqual(["getmouselocation", "--shell"]);
    expect(run.calls[1]!.command).toBe("xdotool");
    expect(run.calls[1]!.args).toContain("click");
    expect(run.calls[1]!.args).toContain("10");

    run.calls.length = 0;
    const frame = await run.desktop.performAndCapture(click);
    expect(Array.from(frame)).toEqual(Array.from(TEST_PNG));
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]!.command).toBe("sh");
    expect(run.calls[0]!.args).toContain("click");

    run.calls.length = 0;
    expect(Array.from(await run.desktop.performAndCapture(openApp))).toEqual(Array.from(TEST_PNG));
    expect(run.calls[0]).toEqual({ command: "xdotool", args: expect.arrayContaining(["exec"]) as unknown as string[] });
    expect(run.calls.map(call => call.command)).toEqual(["xdotool", "scrot", "cat"]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("reads whether the person is in control on every call, not once when the guard is applied", async () => {
    const run = await started();
    let personInControl = false;
    let reads = 0;
    guard(run.desktop, () => { reads += 1; return personInControl; });
    await run.desktop.perform(key);
    expect(inputCalls(run.calls)).toHaveLength(1);
    const afterFirst = reads;
    expect(afterFirst).toBeGreaterThan(0);

    personInControl = true;
    run.calls.length = 0;
    await expectRefused(() => run.desktop.perform(key));
    await expectRefused(() => run.desktop.performAndCapture(key));
    expect(run.calls).toEqual([]);
    expect(reads).toBeGreaterThan(afterFirst);

    personInControl = false;
    await run.desktop.perform(key);
    expect(Array.from(await run.desktop.performAndCapture(key))).toEqual(Array.from(TEST_PNG));
    expect(inputCalls(run.calls)).toHaveLength(2);
    expect(unconfirmed(run.desktop)).toBe(false);
  });
});

describe("the person_in_control desktop error", () => {
  it("carries the person_in_control reason and the ComputerDesktopError name", () => {
    const error = new ComputerDesktopError("person_in_control" as never, MESSAGE);
    expect(error).toBeInstanceOf(Error);
    expect(error.reason).toBe("person_in_control");
    expect(error.name).toBe("ComputerDesktopError");
    expect(error.message).toBe(MESSAGE);
  });
});
