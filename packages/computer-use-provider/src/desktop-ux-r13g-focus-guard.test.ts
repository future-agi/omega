import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComputerViewerEndpoint } from "./desktop.js";
import { FocusGuards, startKeepingFocus } from "./desktop-state.js";
import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { PersonControl } from "./xdotool-input.js";

/**
 * An app the agent starts as the person takes over does not take the keyboard from them. The start's window looks and its focus restore
 * share one deadline, 3 s from the action's start, so the action (and the Take over that waits for it) settles within the bridge's 3 s
 * whatever a look does; a restore still running then is waited for, so the bridge refuses the Take over rather than answer before it lands.
 * After Take over, a background guard keeps the app's windows from keeping the keyboard: it gives the keyboard back to the person's window once each time a look finds one of them active after a look that
 * found another window (a restore that does not move the keyboard is not repeated on every look). The person's windows are the ones
 * visible before the app started, except one the start already took the keyboard back from; picking one is the person's choice. The guard
 * stops on first input, Hand back, or desktop close, waits up to 1 s for an in-flight command, and
 * leaves no timer behind.
 *
 * Scripted: the desktop's xdotool answers (`active`, `windows`) are functions of the fake clock, and Take over is the real {@link PersonControl}.
 */
type Io = Parameters<typeof startKeepingFocus>[0] & { windows(): Promise<ReadonlySet<string>> };
type Guard = { readonly stop: AbortSignal; track(running: Promise<void>): void };
const keep = startKeepingFocus as (io: Io, signal: AbortSignal, guard?: Guard) => Promise<void>;

let t0 = 0;
const at = () => Date.now() - t0;
beforeEach(() => { vi.useFakeTimers(); t0 = Date.now(); });
afterEach(() => { vi.useRealTimers(); });

function scripted(
  active: () => string | undefined | Promise<string | undefined>,
  options: { readonly restore?: () => Promise<unknown>; readonly windows?: readonly string[] | (() => readonly string[]) } = {}
) {
  const restores: { readonly window: string | undefined; readonly at: number }[] = [];
  const reads: number[] = [];
  let looks = 0;
  const io: Io = {
    active: async () => { looks += 1; return active(); },
    start: async () => undefined,
    restore: async (window) => { restores.push({ window, at: at() }); return options.restore?.(); },
    windows: async () => {
      reads.push(at());
      const windows = options.windows ?? ["1"];
      return new Set(typeof windows === "function" ? windows() : windows);
    }
  };
  return { io, restores, reads, looks: () => looks };
}

/** Runs an app start under `control` the way a desktop does, with a guard the test can stop; Take over comes at `takeOverAt` ms. */
function started(io: Io, takeOverAt: number) {
  const control = new PersonControl();
  const close = new AbortController();
  const guards: Promise<void>[] = [];
  let settled: "pending" | "resolved" | "rejected" = "pending";
  let error: unknown;
  const action = control.run(undefined, (signal) => keep(io, signal, { stop: close.signal, track: (running) => { guards.push(running); } }));
  action.then(() => { settled = "resolved"; }, (caught: unknown) => { settled = "rejected"; error = caught; });
  let taking: Promise<void> | undefined;
  setTimeout(() => { taking = control.onControl("you"); taking?.catch(() => undefined); }, takeOverAt);
  return { control, close, guards, settled: () => settled, error: () => error, taking: () => taking };
}

describe("an app start's window looks and focus restore share one deadline from the action's start", () => {
  it("settles by 3 s from the start when a window look after Take over hangs", async () => {
    const pending = new Promise<string | undefined>(() => undefined);
    let first = true;
    const { io } = scripted(() => { if (first) { first = false; return "1"; } return at() >= 100 ? pending : "1"; });
    const run = started(io, 50);
    await vi.advanceTimersByTimeAsync(2_990);
    expect(run.settled()).toBe("pending");
    await vi.advanceTimersByTimeAsync(20);
    expect(run.settled()).toBe("rejected");
    expect(run.error()).toMatchObject({ reason: "person_in_control" });
    run.close.abort();
  });

  it("holds the start, and the Take over that waits for it, while a focus restore still runs at 3 s, so the bridge refuses the Take over", async () => {
    let finish: () => void = () => undefined;
    const { io, restores } = scripted(() => (at() >= 1_000 ? "9" : "1"), { restore: () => new Promise<void>((resolve) => { finish = resolve; }) });
    const run = started(io, 500);
    await vi.advanceTimersByTimeAsync(2_990);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    expect(run.settled()).toBe("pending");
    await vi.advanceTimersByTimeAsync(20);
    // Past the deadline the restore is still waited for: the keyboard does not move after the Take over was answered.
    expect(run.settled()).toBe("pending");
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(run.settled()).toBe("rejected");
    run.close.abort();
  });
});

describe("the focus guard after Take over", () => {
  it("gives the keyboard back to the person's window once each time the app's window that maps after the start settled takes it", async () => {
    let active = "1";
    const { io, restores } = scripted(() => active, { windows: ["1", "2"] });
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(run.settled()).toBe("rejected");
    expect(restores).toEqual([]);
    expect(run.guards).toHaveLength(1);
    // The app's window maps late and the window manager gives it the keyboard; the guard gives it back to the person's.
    active = "9";
    await vi.advanceTimersByTimeAsync(200);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    active = "1";
    await vi.advanceTimersByTimeAsync(200);
    // The person picks a window that was there before the start: their choice. The app's window takes the keyboard again: it goes back to that one.
    active = "2";
    await vi.advanceTimersByTimeAsync(200);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    active = "9";
    await vi.advanceTimersByTimeAsync(200);
    expect(restores.map((restore) => restore.window)).toEqual(["1", "2"]);
    run.close.abort();
    await Promise.all(run.guards);
  });

  it("waits for a slow look without overlapping it, and still restores a window that maps much later", async () => {
    let slow = false;
    let finish: (window: string) => void = () => undefined;
    const { io, restores, looks } = scripted(() => slow ? new Promise<string>((resolve) => { finish = resolve; }) : "1");
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(60_000);
    const seen = looks();
    slow = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(looks()).toBe(seen + 1);
    // The look right after the restore, and the one the person's first input waits for, answer at once.
    slow = false;
    finish("9");
    await vi.advanceTimersByTimeAsync(0);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    await run.control.onPersonInput();
    await Promise.all(run.guards);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops on Hand back and leaves no timer", async () => {
    const { io, looks } = scripted(() => "1");
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(run.guards).toHaveLength(1);
    expect(run.control.onControl("agent")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(run.guards);
    const seen = looks();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(looks()).toBe(seen);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops when the desktop closes and leaves no timer", async () => {
    let active = "1";
    const { io, restores, looks } = scripted(() => active);
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(run.guards).toHaveLength(1);
    run.close.abort();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all(run.guards);
    const seen = looks();
    active = "9";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(looks()).toBe(seen);
    expect(restores).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("takes the keyboard back from a window the app mapped during the start each time the app activates it again", async () => {
    // The app's window maps at 500 ms and takes the keyboard; the start gives it back. The app activates it again later (a browser does on open_url).
    let active = "1";
    let mapped = false;
    const { io, restores } = scripted(() => active, { windows: () => (mapped ? ["1", "9"] : ["1"]) });
    io.restore = async (window) => { restores.push({ window, at: at() }); active = window ?? "1"; };
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(490);
    mapped = true;
    active = "9";
    await vi.advanceTimersByTimeAsync(110);
    expect(run.settled()).toBe("rejected");
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    expect(run.guards).toHaveLength(1);
    active = "9";
    await vi.advanceTimersByTimeAsync(250);
    expect(restores.map((restore) => restore.window)).toEqual(["1", "1"]);
    active = "9";
    await vi.advanceTimersByTimeAsync(250);
    expect(restores.map((restore) => restore.window)).toEqual(["1", "1", "1"]);
    run.close.abort();
    await Promise.all(run.guards);
  });

  it("takes the keyboard back from a window that was there before the start once the start took the keyboard back from it", async () => {
    // A browser window is open before the start; the app start activates it, the start gives the keyboard back, and the app activates it again.
    let active = "1";
    const { io, restores } = scripted(() => active, { windows: ["1", "5"] });
    io.restore = async (window) => { restores.push({ window, at: at() }); active = window ?? "1"; };
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(490);
    active = "5";
    await vi.advanceTimersByTimeAsync(110);
    expect(run.settled()).toBe("rejected");
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    active = "5";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores.map((restore) => restore.window)).toEqual(["1", "1"]);
    run.close.abort();
    await Promise.all(run.guards);
  });

  it("runs no command when Hand back came before the start settled", async () => {
    const { io, restores, reads } = scripted(() => "1");
    const run = started(io, 100);
    await vi.advanceTimersByTimeAsync(200);
    expect(run.control.onControl("agent")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(run.settled()).toBe("rejected");
    const look = io.active;
    let guardLooks = 0;
    io.active = async () => { guardLooks += 1; return look(); };
    await Promise.all(run.guards);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads.filter((read) => read >= 200)).toEqual([]);
    expect(guardLooks).toBe(0);
    expect(restores).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds the desktop's stop until a restore still running at the stop settled, for up to 1 s", async () => {
    let active = "1";
    let finish: (() => void) | undefined;
    const { io, restores } = scripted(() => active, { restore: () => new Promise<void>((resolve) => { finish = resolve; }) });
    const guards = new FocusGuards();
    const control = new PersonControl();
    const action = control.run(undefined, (signal) => keep(io, signal, guards.host())).catch(() => undefined);
    setTimeout(() => { control.onControl("you")?.catch(() => undefined); }, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    await action;
    active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores.map((restore) => restore.window)).toEqual(["1"]);
    let ended = false;
    const ending = guards.end().then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(500);
    expect(ended).toBe(false);
    finish?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toBe(true);
    await ending;

    // A restore that does not finish holds the stop for 1 s.
    guards.open();
    active = "1";
    const again = new PersonControl();
    const second = again.run(undefined, (signal) => keep(io, signal, guards.host())).catch(() => undefined);
    setTimeout(() => { again.onControl("you")?.catch(() => undefined); }, 100);
    await vi.advanceTimersByTimeAsync(2_100);
    await second;
    active = "9";
    await vi.advanceTimersByTimeAsync(150);
    expect(restores).toHaveLength(2);
    ended = false;
    const hung = guards.end().then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(990);
    expect(ended).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(ended).toBe(true);
    await hung;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not run when no Take over came while the app started", async () => {
    const { io } = scripted(() => (at() >= 500 ? "9" : "1"));
    const run = started(io, 10_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(run.settled()).toBe("resolved");
    expect(run.guards).toEqual([]);
    await vi.advanceTimersByTimeAsync(9_000);
    await run.taking();
  });
});

describe("the sandbox desktop's focus guard", () => {
  it("activates the person's window again when the app's window maps late, and stops sending looks once the desktop stops", async () => {
    const display = { active: "1" as string | undefined, sent: [] as string[] };
    const ok = { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
    const exec: SandboxExec = async (command, args) => {
      if (command !== "xdotool") return ok;
      display.sent.push(args.join(" "));
      if (args[0] === "getdisplaygeometry") return { ...ok, stdout: new TextEncoder().encode("1280 800\n") };
      if (args[0] === "getactivewindow") return display.active === undefined ? { ...ok, exitCode: 1 } : { ...ok, stdout: new TextEncoder().encode(`${display.active}\n`) };
      if (args[0] === "search" && args.includes("--onlyvisible")) return { ...ok, stdout: new TextEncoder().encode("1\n2\n") };
      if (args[0] === "windowactivate") display.active = args.at(-1);
      return ok;
    };
    const viewer = async (): Promise<ComputerViewerEndpoint> => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/t", close: async () => undefined });
    const desktop = new SandboxComputerDesktop({ exec, viewer, apps: { editor: ["xedit"] } });
    const control = new PersonControl();
    guardInputWhilePersonInControl(desktop, control);
    await desktop.start();
    await desktop.openViewer!();
    const opening = desktop.perform({ type: "open_app", app: "editor" }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    const taking = control.onControl("you");
    await vi.advanceTimersByTimeAsync(2_100);
    expect(await opening).toMatchObject({ reason: "person_in_control" });
    await taking;
    display.active = "9";
    await vi.advanceTimersByTimeAsync(300);
    expect(display.active).toBe("1");
    expect(display.sent).toContain("windowactivate 1");
    await desktop.stop();
    const sent = display.sent.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(display.sent.length).toBe(sent);
    expect(vi.getTimerCount()).toBe(0);
  });
});
