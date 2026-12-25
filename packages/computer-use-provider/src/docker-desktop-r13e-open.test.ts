import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { ComputerDesktopError } from "./desktop-error.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { openedApp } from "./test-desktop.test-support.js";

/**
 * `open_app` on the Docker desktop while a viewer is open, where the person can take over. An app started before Take over maps its
 * window after it, and the window manager gives a new window the keyboard: the person would then type into the agent's app. So the
 * start reads the active window first and starts nothing once Take over has come; after the start it stays in flight (for a bounded
 * time) until the app's window is active, and a Take over in that time gives the keyboard back to the window that was active, then
 * rejects with `person_in_control`. Refused outright while the person is in control, as any input. With no viewer open nothing changes:
 * the app starts at once.
 *
 * `openVncViewer` is replaced, keeping the module's other exports, so the test reaches `onControl` without a browser or a container.
 */
const captured = vi.hoisted(() => ({ hosts: [] as unknown[] }));
vi.mock("./vnc-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vnc-tunnel.js")>();
  return {
    ...actual,
    openVncViewer: vi.fn(async (host: unknown) => {
      captured.hosts.push(host);
      return { protocol: "vnc" as const, host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/token", close: async () => undefined };
    })
  };
});

type Who = "you" | "agent";
type ControlHost = VncViewerHost & { readonly onControl?: (who: Who) => Promise<void> | void | undefined };
const MESSAGE = "The person has control of the desktop in the viewer. Wait for Hand back, then try again.";
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(2);
  }
}

/** A fake display: which window has the keyboard, and the apps started on it. */
interface Display {
  /** The active window's id; `undefined` when none is (getactivewindow then exits 1). */
  active: string | undefined;
  /** Each app start, by its argv. */
  readonly started: string[][];
  /** What happened, in order: `start <app>`, `map <id>`, `activate <id>`, `focus-root`, `read`, test marks. */
  readonly events: string[];
  /** How long after its start an app's window maps and takes the keyboard; `undefined`: it never takes it. */
  mapAfterMs: number | undefined;
  /** Called before the active window is answered; a returned promise holds the answer. */
  beforeRead: () => Promise<void> | undefined;
}

interface Rig { readonly desktop: DockerDesktop; readonly display: Display; control(who: Who): Promise<void> | void | undefined }

const desktops: DockerDesktop[] = [];
afterEach(async () => {
  for (const desktop of desktops.splice(0)) await desktop.stop().catch(() => undefined);
});

async function rig(options: { viewer?: boolean } = {}): Promise<Rig> {
  const display: Display = { active: "100", started: [], events: [], mapAfterMs: 50, beforeRead: () => undefined };
  let nextId = 200;
  const runner: CommandRunner = async (argv) => {
    const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    if (argv[1] !== "exec") return ok;
    const app = openedApp(argv);
    if (app !== undefined) {
      display.started.push(app);
      display.events.push(`start ${app[0]}`);
      if (display.mapAfterMs !== undefined) {
        const id = String(nextId++);
        setTimeout(() => { display.active = id; display.events.push(`map ${id}`); }, display.mapAfterMs);
      }
      return ok;
    }
    const at = argv.indexOf(XDOTOOL_PATH);
    if (at < 0) return ok;
    const args = argv.slice(at + 1);
    if (args[0] === "getactivewindow") {
      display.events.push("read");
      await display.beforeRead();
      return display.active === undefined
        ? { ...ok, code: 1, stderr: "XGetWindowProperty[_NET_ACTIVE_WINDOW] failed (code=1)\n" }
        : { ...ok, stdout: new TextEncoder().encode(`${display.active}\n`) };
    }
    if (args[0] === "windowactivate") { display.active = args.at(-1); display.events.push(`activate ${args.at(-1)}`); return ok; }
    if (args[0] === "search" && args.includes("windowfocus")) { display.active = undefined; display.events.push("focus-root"); return ok; }
    return ok;
  };
  const desktop = new DockerDesktop({ name: "omega-cu-open", runner, readyPollMs: 1, apps: { editor: ["xedit"] } });
  desktops.push(desktop);
  await desktop.start();
  captured.hosts.length = 0;
  if (options.viewer !== false) await desktop.openViewer();
  const host = captured.hosts[0] as ControlHost | undefined;
  return { desktop, display, control: (who) => host?.onControl?.(who) };
}

function expectPersonInControl(error: unknown): void {
  expect(error).toBeInstanceOf(ComputerDesktopError);
  expect((error as ComputerDesktopError).reason).toBe("person_in_control");
  expect((error as ComputerDesktopError).message).toBe(MESSAGE);
}
const caught = (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);
const editor = { type: "open_app", app: "editor" } as const;

describe("open_app on the Docker desktop while a viewer is open", () => {
  it("refuses open_app after Take over and starts nothing", async () => {
    const run = await rig();
    await run.control("you");
    expectPersonInControl(await caught(run.desktop.perform(editor)));
    expect(run.display.started).toEqual([]);
  });

  it("starts nothing when Take over comes while the start is reading the active window", async () => {
    const run = await rig();
    let answer!: () => void;
    run.display.beforeRead = () => new Promise<void>((resolve) => { answer = resolve; });
    const opening = run.desktop.perform(editor);
    void opening.catch(() => undefined);
    await until(() => run.display.events.includes("read"), "the read of the active window");
    const taking = run.control("you");
    answer();
    expectPersonInControl(await caught(opening));
    await taking;
    expect(run.display.started).toEqual([]);
    expect(run.display.active).toBe("100");
  });

  it("gives the keyboard back to the window that was active when the app's window maps after Take over, before Take over resolves", async () => {
    const run = await rig();
    run.display.mapAfterMs = 150;
    const opening = run.desktop.perform(editor);
    void opening.catch(() => undefined);
    await until(() => run.display.started.length === 1, "the app's start");
    const taking = run.control("you");
    expect(taking).toBeInstanceOf(Promise);
    void (taking as Promise<void>).then(() => { run.display.events.push("#taken"); });
    expectPersonInControl(await caught(opening));
    await taking;
    expect(run.display.active).toBe("100");
    const events = run.display.events.filter((event) => event !== "read");
    expect(events).toEqual(["start xedit", "map 200", "activate 100", "#taken"]);
  });

  it("gives the keyboard back to the screen when no window was active and the app's window maps after Take over", async () => {
    const run = await rig();
    run.display.active = undefined;
    run.display.mapAfterMs = 100;
    const opening = run.desktop.perform(editor);
    void opening.catch(() => undefined);
    await until(() => run.display.started.length === 1, "the app's start");
    const taking = run.control("you");
    expectPersonInControl(await caught(opening));
    await taking;
    expect(run.display.active).toBeUndefined();
    expect(run.display.events.filter((event) => event !== "read")).toEqual(["start xedit", "map 200", "focus-root"]);
  });

  it("resolves once the app's window is active when nobody takes over, and leaves it active", async () => {
    const run = await rig();
    run.display.mapAfterMs = 100;
    const started = Date.now();
    await run.desktop.perform(editor);
    expect(run.display.active).toBe("200");
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(run.display.events.filter((event) => event !== "read")).toEqual(["start xedit", "map 200"]);
  });

  it("stays in flight a bounded time for an app whose window does not take the keyboard", async () => {
    const run = await rig();
    run.display.mapAfterMs = undefined;
    const started = Date.now();
    await run.desktop.perform(editor);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(1_500);
    expect(took).toBeLessThan(4_000);
    expect(run.display.active).toBe("100");
  });

  it("runs open_app again after Hand back", async () => {
    const run = await rig();
    await run.control("you");
    expectPersonInControl(await caught(run.desktop.perform(editor)));
    await run.control("agent");
    await run.desktop.perform(editor);
    expect(run.display.started).toEqual([["xedit"]]);
  });
});

describe("open_app on the Docker desktop with no viewer open", () => {
  it("starts the app at once, with no read of the active window", async () => {
    const run = await rig({ viewer: false });
    run.display.mapAfterMs = 500;
    const started = Date.now();
    await run.desktop.perform(editor);
    expect(Date.now() - started).toBeLessThan(400);
    expect(run.display.events).toEqual(["start xedit"]);
  });
});
