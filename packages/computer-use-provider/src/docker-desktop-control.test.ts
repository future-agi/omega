import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComputerAction } from "./actions.js";
import type { CommandResult, CommandRunner } from "./command-runner.js";
import { ComputerDesktopError } from "./desktop-error.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { openedApp } from "./test-desktop.test-support.js";

/**
 * The Docker desktop while the person holds control in the browser viewer. The viewer's Take over and Hand back reach the desktop through the
 * `onControl` of the host it hands `openVncViewer`. While the person is in control every kind of agent input is refused with `person_in_control`
 * before any command reaches the desktop; an action already running (or queued behind one) at Take over is aborted with the same refusal, and
 * Take over's promise resolves only once that action's releases were sent. The abort does not block the desktop's input: after Hand back the
 * next action runs. Screenshots and the cursor position keep working throughout.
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
type InputAction = Exclude<ComputerAction, { readonly type: "screenshot" | "cursor_position" | "zoom" }>;
type ControlHost = VncViewerHost & { readonly onControl?: (who: Who) => Promise<void> | void | undefined };

const MESSAGE = "The person has control of the desktop in the viewer. Wait for Hand back, then try again.";
/** A 2x1 PNG: signature, then an IHDR chunk whose width and height a reader takes. */
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0
]);
const READS = new Set(["getmouselocation", "getactivewindow", "search"]);

const click: InputAction = { type: "click", x: 10, y: 20, button: "left", clicks: 1 };
const hold = (duration: number): InputAction => ({ type: "hold_key", key: "Return", duration });

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits until `check` holds, polling; fails after `ms`. */
async function until(check: () => boolean, what: string, ms = 2_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(2);
  }
}

type Outcome = { readonly settled: "resolved" } | { readonly settled: "rejected"; readonly error: unknown } | { readonly settled: "pending" };
/** How `promise` stands after at most `ms`: resolved, rejected (with the error) or still pending. */
function within(promise: Promise<unknown>, ms: number): Promise<Outcome> {
  return Promise.race([
    promise.then((): Outcome => ({ settled: "resolved" }), (error: unknown): Outcome => ({ settled: "rejected", error })),
    delay(ms).then((): Outcome => ({ settled: "pending" }))
  ]);
}

function expectPersonInControl(outcome: Outcome): void {
  expect(outcome.settled).toBe("rejected");
  const error = (outcome as { readonly error?: unknown }).error;
  expect(error).toBeInstanceOf(ComputerDesktopError);
  expect((error as ComputerDesktopError).reason).toBe("person_in_control");
  expect((error as ComputerDesktopError).message).toBe(MESSAGE);
}

/** Runs `step` so a synchronous throw and a rejection both arrive as a rejection. */
const attempt = (step: () => Promise<unknown>): Promise<unknown> => (async () => step())();

interface Rig {
  readonly desktop: DockerDesktop;
  readonly host: ControlHost;
  /** Every input command the desktop was sent, in order: the xdotool arguments, or `open_app` with the app's argv. */
  readonly inputs: string[][];
  /** Input commands and test marks, in the order they happened. */
  readonly events: string[];
  /** Called before an input command is answered; a returned promise holds the answer until it settles. */
  before: (args: readonly string[]) => Promise<void> | undefined;
  /** Take over (`you`) or Hand back (`agent`) as the viewer reports it. */
  control(who: Who): Promise<void> | void | undefined;
}

const desktops: DockerDesktop[] = [];
afterEach(async () => {
  for (const desktop of desktops.splice(0)) await desktop.stop().catch(() => undefined);
});

/** A started Docker desktop over a fake docker CLI, with its viewer open. */
async function rig(): Promise<Rig> {
  const inputs: string[][] = [];
  const events: string[] = [];
  const state: Rig = {
    desktop: undefined as unknown as DockerDesktop,
    host: undefined as unknown as ControlHost,
    inputs,
    events,
    before: () => undefined,
    control(who) {
      const onControl = (state.host as { onControl?: unknown }).onControl;
      // Absent before the fix: Take over then changes nothing, and the assertions below say what is missing.
      return typeof onControl === "function" ? (onControl as (who: Who) => Promise<void> | void | undefined).call(state.host, who) : undefined;
    }
  };
  const runner: CommandRunner = async (argv) => {
    const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    if (argv.includes("scrot")) return { ...ok, stdout: TINY_PNG };
    const opened = openedApp(argv);
    if (opened !== undefined) {
      const args = ["open_app", ...opened];
      inputs.push(args);
      events.push(args.join(" "));
      return ok;
    }
    const at = argv.indexOf(XDOTOOL_PATH);
    if (argv[1] === "exec" && at >= 0) {
      const args = argv.slice(at + 1);
      if (args[0] === "getmouselocation") return { ...ok, stdout: new TextEncoder().encode("X=5\nY=6\nSCREEN=0\nWINDOW=1\n") };
      if (!READS.has(args[0]!)) {
        inputs.push([...args]);
        events.push(args.join(" "));
        await state.before(args);
      }
      return ok;
    }
    return ok;
  };
  const desktop = new DockerDesktop({ name: "omega-cu-control", runner, readyPollMs: 1, apps: { editor: ["xedit", "/home/omega/notes.txt"] } });
  desktops.push(desktop);
  await desktop.start();
  captured.hosts.length = 0;
  await desktop.openViewer();
  expect(captured.hosts).toHaveLength(1);
  (state as { host: ControlHost }).host = captured.hosts[0] as ControlHost;
  (state as { desktop: DockerDesktop }).desktop = desktop;
  return state;
}

const unconfirmed = (desktop: DockerDesktop) => (desktop as unknown as { unconfirmedInput: boolean }).unconfirmedInput;
const isPromise = (value: unknown): value is Promise<void> => typeof (value as { then?: unknown } | undefined)?.then === "function";

describe("the Docker desktop's viewer host", () => {
  it("hands openVncViewer a host with an onControl function, so the viewer's Take over and Hand back reach the desktop", async () => {
    const run = await rig();
    expect(typeof (run.host as { onControl?: unknown }).onControl).toBe("function");
    expect(run.host.container).toBe("omega-cu-control");
  });
});

describe("the Docker desktop's input while the person is in control in the viewer", () => {
  it("refuses every kind of input with person_in_control before any command reaches the desktop", async () => {
    const run = await rig();
    await run.control("you");
    const actions: InputAction[] = [
      click,
      { type: "move", x: 1, y: 2 },
      { type: "key", keys: "Return" },
      { type: "type", text: "secret" },
      { type: "scroll", x: 5, y: 5, direction: "down", amount: 1 },
      { type: "drag", from: { x: 1, y: 1 }, to: { x: 9, y: 9 }, button: "left" },
      { type: "left_mouse_down" },
      hold(0.05),
      { type: "wait", ms: 50 },
      { type: "open_app", app: "editor" }
    ];
    for (const action of actions) {
      expectPersonInControl(await within(attempt(() => run.desktop.perform(action)), 1_000));
    }
    expect(run.inputs).toEqual([]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("keeps taking screenshots and reading the cursor position while the person is in control", async () => {
    const run = await rig();
    await run.control("you");
    expect(Array.from(await run.desktop.screenshot())).toEqual(Array.from(TINY_PNG));
    expect(await run.desktop.cursorPosition()).toEqual({ x: 5, y: 6 });
    expectPersonInControl(await within(attempt(() => run.desktop.perform(click)), 1_000));
    expect(run.inputs).toEqual([]);
  });

  it("runs input again after Hand back", async () => {
    const run = await rig();
    await run.control("you");
    expectPersonInControl(await within(attempt(() => run.desktop.perform(click)), 1_000));
    expect(run.inputs).toEqual([]);
    await run.control("agent");
    await expect(run.desktop.perform(click)).resolves.toBeUndefined();
    expect(run.inputs).toHaveLength(1);
    expect(run.inputs[0]).toContain("click");
    await expect(run.desktop.perform({ type: "open_app", app: "editor" })).resolves.toBeUndefined();
    expect(run.inputs.at(-1)).toEqual(["open_app", "xedit", "/home/omega/notes.txt"]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("aborts a held key at Take over, sends its keyup before Take over's promise resolves, and leaves input unblocked for after Hand back", async () => {
    const run = await rig();
    // A slow keyup: a Take over that resolved before the release was sent would be seen here.
    run.before = (args) => (args[0] === "keyup" ? delay(100) : undefined);
    const held = run.desktop.perform(hold(5));
    void held.catch(() => undefined);
    await until(() => run.events.includes("keydown -- Return"), "the keydown");

    const tookAt = Date.now();
    const taking = run.control("you");
    // What had been sent when Take over's promise resolved.
    const sentWhenTaken = isPromise(taking) ? taking.then(() => [...run.events]) : undefined;
    const outcome = await within(held, 2_000);
    expectPersonInControl(outcome);
    expect(Date.now() - tookAt).toBeLessThan(2_000);

    expect(isPromise(taking)).toBe(true);
    expect(await sentWhenTaken).toContain("keyup -- Return");
    expect(run.inputs).toEqual([["keydown", "--", "Return"], ["keyup", "--", "Return"]]);
    expect(unconfirmed(run.desktop)).toBe(false);

    // Still the person's: refused, nothing sent.
    expectPersonInControl(await within(attempt(() => run.desktop.perform(click)), 1_000));
    expect(run.inputs).toHaveLength(2);

    await run.control("agent");
    await expect(run.desktop.perform(click)).resolves.toBeUndefined();
    expect(run.inputs.at(-1)).toContain("click");
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("aborts an action queued behind the held key at Take over without sending it", async () => {
    const run = await rig();
    const held = run.desktop.perform(hold(5));
    void held.catch(() => undefined);
    await until(() => run.events.includes("keydown -- Return"), "the keydown");
    const queued = run.desktop.perform(click);
    void queued.catch(() => undefined);

    const taking = run.control("you");
    expectPersonInControl(await within(held, 2_000));
    expectPersonInControl(await within(queued, 2_000));
    expect(isPromise(taking)).toBe(true);
    await taking;
    expect(run.inputs).toEqual([["keydown", "--", "Return"], ["keyup", "--", "Return"]]);
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("aborts a wait at Take over at once", async () => {
    const run = await rig();
    const waiting = run.desktop.perform({ type: "wait", ms: 5_000 });
    void waiting.catch(() => undefined);
    await delay(20);
    const tookAt = Date.now();
    const taking = run.control("you");
    expectPersonInControl(await within(waiting, 2_000));
    expect(Date.now() - tookAt).toBeLessThan(2_000);
    expect(isPromise(taking)).toBe(true);
    await taking;
    expect(unconfirmed(run.desktop)).toBe(false);
  });

  it("stops a long type at Take over: the chunk in flight finishes and no later chunk is sent", async () => {
    const run = await rig();
    const text = "The quick brown fox jumps over the lazy dog. ".repeat(5).slice(0, 200);
    expect(text).toHaveLength(200);
    let release!: () => void;
    const firstChunk = new Promise<void>((resolve) => { release = resolve; });
    run.before = (args) => (args[0] === "type" ? firstChunk : undefined);
    const typing = run.desktop.perform({ type: "type", text });
    void typing.catch(() => undefined);
    await until(() => run.inputs.length > 0, "the first type command");

    const taking = run.control("you");
    release();
    const outcome = await within(typing, 2_000);
    expect(outcome.settled).toBe("rejected");
    const stopped = (outcome as { readonly error?: unknown }).error;
    expect(stopped).toBeInstanceOf(ComputerDesktopError);
    expect((stopped as ComputerDesktopError).reason).toBe("person_in_control");
    // The refusal says how much was typed, so the caller can type the rest after Hand back.
    expect((stopped as ComputerDesktopError).typed).toBe(32);
    expect((stopped as ComputerDesktopError).message).toBe("The person has control of the desktop in the viewer. 32 of 200 characters were typed; wait for Hand back, then type the rest.");
    expect(isPromise(taking)).toBe(true);
    await taking;
    // Only the first chunk of at most 32 characters was sent; the rest of the text never reached the desktop.
    expect(run.inputs).toEqual([["type", "--delay", "12", "--", text.slice(0, 32)]]);
    expect(unconfirmed(run.desktop)).toBe(false);

    await run.control("agent");
    run.before = () => undefined;
    await expect(run.desktop.perform({ type: "type", text: "ok" })).resolves.toBeUndefined();
    expect(run.inputs.at(-1)).toEqual(["type", "--delay", "12", "--", "ok"]);
  });

  it("types a long text as chunks of at most 32 code points, in order, when nobody takes over", async () => {
    const run = await rig();
    const text = `${"\u{1F600}".repeat(40)}${"abc".repeat(10)}`;
    await run.desktop.perform({ type: "type", text });
    const chunks = run.inputs.map((args) => {
      expect(args.slice(0, 4)).toEqual(["type", "--delay", "12", "--"]);
      expect(args).toHaveLength(5);
      return args[4]!;
    });
    expect(chunks.map((chunk) => Array.from(chunk).length)).toEqual([32, 32, 6]);
    expect(chunks.join("")).toBe(text);
  });
});
