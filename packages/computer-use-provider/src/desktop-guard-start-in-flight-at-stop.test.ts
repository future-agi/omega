import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { FocusGuards, startKeepingFocus } from "./desktop-state.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { PersonControl } from "./xdotool-input.js";
import { openedApp } from "./test-desktop.test-support.js";

/**
 * An app start still in flight when its desktop's focus guards end leaves its guard after that end took stock. When the stop fails and
 * the guards start again, that guard starts too, so the app's window is not left unguarded; when the desktop starts afresh instead, it
 * does not carry into the new desktop.
 *
 * Scripted: the desktop's xdotool answers are functions of the clock, and Take over is the real {@link PersonControl}.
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

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

/** An app start whose window takes the keyboard 200 ms after it, with Take over at 100 ms, under `guards`. */
function startInFlight(guards: FocusGuards) {
  const state = { active: "1" };
  const restores: (string | undefined)[] = [];
  const io = {
    active: async () => state.active,
    start: async () => { setTimeout(() => { state.active = "9"; }, 200); },
    restore: async (window: string | undefined) => { restores.push(window); if (window !== undefined) state.active = window; return { code: 0 }; },
    windows: async () => new Set(["1"])
  };
  const control = new PersonControl();
  const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, guards.host())).catch(() => undefined);
  setTimeout(() => { control.onControl("you")?.catch(() => undefined); }, 100);
  return { state, restores, action };
}

describe("a focus guard whose app start was in flight when the guards ended", () => {
  it("starts when the stop fails and the guards start again", async () => {
    vi.useFakeTimers();
    const guards = new FocusGuards();
    const { state, restores, action } = startInFlight(guards);
    await vi.advanceTimersByTimeAsync(150);
    // The stop takes stock while the start is in flight, and fails after the start left its guard.
    const ending = guards.end();
    await vi.advanceTimersByTimeAsync(200);
    await action;
    expect(restores).toEqual(["1"]);
    const restart = await ending;
    restart();
    state.active = "9";
    await vi.advanceTimersByTimeAsync(300);
    expect(restores).toEqual(["1", "1"]);
    expect(state.active).toBe("1");
    await guards.end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts at once when its start settles after the guards started again", async () => {
    vi.useFakeTimers();
    const guards = new FocusGuards();
    const { state, restores, action } = startInFlight(guards);
    await vi.advanceTimersByTimeAsync(150);
    (await guards.end())();
    await vi.advanceTimersByTimeAsync(200);
    await action;
    expect(restores).toEqual(["1"]);
    state.active = "9";
    await vi.advanceTimersByTimeAsync(300);
    expect(restores).toEqual(["1", "1"]);
    await guards.end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not carry into a desktop started after the stop", async () => {
    vi.useFakeTimers();
    const guards = new FocusGuards();
    const { state, restores, action } = startInFlight(guards);
    await vi.advanceTimersByTimeAsync(150);
    const ending = guards.end();
    await vi.advanceTimersByTimeAsync(200);
    await action;
    await ending;
    // The stop committed: the desktop starts afresh.
    guards.open();
    state.active = "9";
    await vi.advanceTimersByTimeAsync(300);
    expect(restores).toEqual(["1"]);
    await guards.end();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("a Docker desktop app start in flight at a Stop that fails", () => {
  it("leaves its focus guard running after the failed Stop", async () => {
    const display = { active: "100" as string | undefined, failRemoval: true, started: false };
    const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    const runner: CommandRunner = async (argv) => {
      if (argv[1] === "rm") return display.failRemoval ? { ...ok, code: 1, stderr: "daemon busy" } : ok;
      if (argv[1] !== "exec") return ok;
      if (openedApp(argv) !== undefined) {
        display.started = true;
        setTimeout(() => { display.active = "200"; }, 100);
        return ok;
      }
      const at = argv.indexOf(XDOTOOL_PATH);
      if (at < 0) return ok;
      const args = argv.slice(at + 1);
      const out = (text: string) => ({ ...ok, stdout: new TextEncoder().encode(`${text}\n`) });
      if (args[0] === "getactivewindow") return display.active === undefined ? { ...ok, code: 1 } : out(display.active);
      if (args[0] === "search" && args.includes("--onlyvisible")) return out("100");
      if (args[0] === "getwindowpid") return out(args[1] === "100" ? "101" : "202");
      if (args[0] === "windowactivate") display.active = args.at(-1);
      return ok;
    };
    const desktop = new DockerDesktop({ name: "omega-cu-guard-start-at-stop", runner, readyPollMs: 1, apps: { editor: ["xedit"] } });
    cleanups.push(async () => { display.failRemoval = false; await desktop.stop(); });
    await desktop.start();
    captured.hosts.length = 0;
    await desktop.openViewer();
    const host = captured.hosts[0] as VncViewerHost & { readonly onControl?: (who: "you" | "agent") => Promise<void> | void | undefined };
    const opening = desktop.perform({ type: "open_app", app: "editor" }).catch((error: unknown) => error);
    await waitFor(() => display.started, "the editor's start");
    const taking = host.onControl!("you");
    // The Stop comes while the start still waits for the editor's window.
    const stopping = desktop.stop();
    stopping.catch(() => undefined);
    expect(await opening).toMatchObject({ reason: "person_in_control" });
    await taking;
    await expect(stopping).rejects.toThrow(/could not confirm removal/);
    display.active = "300";
    await waitFor(() => display.active === "100", "the guard to give the keyboard back after the failed Stop");
  });
});
