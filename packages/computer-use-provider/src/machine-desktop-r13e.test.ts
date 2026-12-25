import { describe, expect, it } from "vitest";

import type { ComputerAction } from "./actions.js";
import { ComputerDesktopError } from "./desktop-error.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { openedApp, TEST_PNG } from "./test-desktop.test-support.js";
import { PersonControl } from "./xdotool-input.js";

/**
 * `open_app` and `open_url` on a machine desktop (a sandbox desktop whose input goes through a {@link PersonControl}) while a viewer is
 * open, where the person can take over. An app started before Take over maps its window after it, and the window manager gives a new
 * window the keyboard: the person would then type into the agent's app. So the start reads the active window first and starts nothing
 * once Take over has come; after the start it stays in flight (for a bounded time) until the app's window is active, and a Take over in
 * that time gives the keyboard back to the window that was active, then rejects with `person_in_control`. Refused outright while the
 * person is in control, as any input. With no viewer open nothing changes: the app starts at once.
 */
type ExecResult = Awaited<ReturnType<SandboxExec>>;
type InputAction = Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>;
const MESSAGE = "The person has control of the desktop in the viewer. Wait for Hand back, then try again.";
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(2);
  }
}

interface Display {
  active: string | undefined;
  readonly started: string[][];
  readonly events: string[];
  mapAfterMs: number | undefined;
  beforeRead: () => Promise<void> | undefined;
}

async function rig(options: { viewer?: boolean } = {}) {
  const display: Display = { active: "100", started: [], events: [], mapAfterMs: 50, beforeRead: () => undefined };
  let nextId = 200;
  const ok: ExecResult = { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
  const exec: SandboxExec = async (command, args) => {
    const app = openedApp(args);
    if (app !== undefined) {
      display.started.push(app);
      display.events.push(`start ${app[0]}`);
      if (display.mapAfterMs !== undefined) {
        const id = String(nextId++);
        setTimeout(() => { display.active = id; display.events.push(`map ${id}`); }, display.mapAfterMs);
      }
      return ok;
    }
    if (command === "cat" || command === "sh") return { ...ok, stdout: TEST_PNG };
    if (command !== "xdotool") return ok;
    if (args[0] === "getdisplaygeometry") return { ...ok, stdout: new TextEncoder().encode("1280 800\n") };
    if (args[0] === "getactivewindow") {
      display.events.push("read");
      await display.beforeRead();
      return display.active === undefined ? { ...ok, exitCode: 1, stderr: "XGetWindowProperty[_NET_ACTIVE_WINDOW] failed (code=1)\n" } : { ...ok, stdout: new TextEncoder().encode(`${display.active}\n`) };
    }
    if (args[0] === "windowactivate") { display.active = args.at(-1); display.events.push(`activate ${args.at(-1)}`); return ok; }
    if (args[0] === "search" && args.includes("windowfocus")) { display.active = undefined; display.events.push("focus-root"); return ok; }
    return ok;
  };
  const viewer = async (): Promise<ComputerViewerEndpoint> => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/t", close: async () => undefined });
  const desktop = new SandboxComputerDesktop({ exec, viewer, apps: { editor: ["xedit"], browser: ["firefox", "--new-window"] } });
  const control = new PersonControl();
  guardInputWhilePersonInControl(desktop, control);
  await desktop.start();
  if (options.viewer !== false) await desktop.openViewer!();
  return { desktop, display, control };
}

function expectPersonInControl(error: unknown): void {
  expect(error).toBeInstanceOf(ComputerDesktopError);
  expect((error as ComputerDesktopError).reason).toBe("person_in_control");
  expect((error as ComputerDesktopError).message).toBe(MESSAGE);
}
const caught = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);
const editor: InputAction = { type: "open_app", app: "editor" };
const page: InputAction = { type: "open_url", url: "https://example.com/" };

describe.each([
  ["open_app", editor, ["xedit"]],
  ["open_url", page, ["firefox", "--new-window", "https://example.com/"]]
] as const)("%s on a machine desktop while a viewer is open", (_name, action, argv) => {
  it("is refused after Take over and starts nothing, through perform and performAndCapture", async () => {
    const run = await rig();
    await run.control.onControl("you");
    expectPersonInControl(await caught(run.desktop.perform(action)));
    expectPersonInControl(await caught(run.desktop.performAndCapture(action)));
    expect(run.display.started).toEqual([]);
  });

  it("starts nothing when Take over comes while the start is reading the active window", async () => {
    const run = await rig();
    let answer!: () => void;
    run.display.beforeRead = () => new Promise<void>((resolve) => { answer = resolve; });
    const opening = run.desktop.perform(action);
    void opening.catch(() => undefined);
    await until(() => run.display.events.includes("read"), "the read of the active window");
    const taking = run.control.onControl("you");
    answer();
    expectPersonInControl(await caught(opening));
    await taking;
    expect(run.display.started).toEqual([]);
  });

  it("gives the keyboard back to the window that was active when the app's window maps after Take over, before Take over resolves", async () => {
    const run = await rig();
    run.display.mapAfterMs = 150;
    const opening = run.desktop.perform(action);
    void opening.catch(() => undefined);
    await until(() => run.display.started.length === 1, "the app's start");
    const taking = run.control.onControl("you");
    expect(taking).toBeInstanceOf(Promise);
    void taking!.then(() => { run.display.events.push("#taken"); });
    expectPersonInControl(await caught(opening));
    await taking;
    expect(run.display.started).toEqual([[...argv]]);
    expect(run.display.active).toBe("100");
    expect(run.display.events.filter((event) => event !== "read")).toEqual([`start ${argv[0]}`, "map 200", "activate 100", "#taken"]);
  });

  it("resolves once the app's window is active when nobody takes over", async () => {
    const run = await rig();
    run.display.mapAfterMs = 100;
    await run.desktop.perform(action);
    expect(run.display.active).toBe("200");
    expect(run.display.events.filter((event) => event !== "read")).toEqual([`start ${argv[0]}`, "map 200"]);
  });
});

describe("open_app on a machine desktop", () => {
  it("gives the keyboard back to the screen when no window was active and the app's window maps after Take over", async () => {
    const run = await rig();
    run.display.active = undefined;
    run.display.mapAfterMs = 100;
    const opening = run.desktop.performAndCapture(editor);
    void opening.catch(() => undefined);
    await until(() => run.display.started.length === 1, "the app's start");
    const taking = run.control.onControl("you");
    expectPersonInControl(await caught(opening));
    await taking;
    expect(run.display.active).toBeUndefined();
    expect(run.display.events.filter((event) => event !== "read")).toEqual(["start xedit", "map 200", "focus-root"]);
  });

  it("starts the app at once with no viewer open, with no read of the active window", async () => {
    const run = await rig({ viewer: false });
    run.display.mapAfterMs = 500;
    const started = Date.now();
    await run.desktop.perform(editor);
    expect(Date.now() - started).toBeLessThan(400);
    expect(run.display.events).toEqual(["start xedit"]);
  });

  it("runs open_app again after Hand back", async () => {
    const run = await rig();
    await run.control.onControl("you");
    expectPersonInControl(await caught(run.desktop.perform(editor)));
    run.control.onControl("agent");
    await run.desktop.perform(editor);
    expect(run.display.started).toEqual([["xedit"]]);
  });
});
