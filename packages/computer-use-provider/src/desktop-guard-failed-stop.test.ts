import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { FocusGuards, startKeepingFocus } from "./desktop-state.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import { inputReleasesOf, SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { PersonControl } from "./xdotool-input.js";
import { openedApp } from "./test-desktop.test-support.js";

/**
 * A Stop ends the focus guards an app start left after Take over, since they run commands on the desktop. When the Stop fails, the
 * desktop stays live and the person keeps control, so the guards that were running start again: an app window that takes the keyboard
 * after the failed Stop is given back to the person's window. A guard that the person's input or Hand back ended stays ended.
 *
 * Scripted displays, not an X server: `windowactivate` moves the keyboard as the desktop's command asks.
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
type ControlHost = VncViewerHost & {
  readonly onControl?: (who: Who) => Promise<void> | void | undefined;
  readonly onPersonInput?: () => Promise<void> | void | undefined;
};
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(5);
  }
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

/** A Docker desktop whose `docker rm` fails while `failRemoval` is set; the editor's window maps 100 ms after its start. */
async function dockerAfterTakeOver() {
  const display = { active: "100" as string | undefined, failRemoval: true, started: false, activates: [] as string[] };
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
    if (args[0] === "windowactivate") { display.active = args.at(-1); display.activates.push(args.at(-1)!); }
    return ok;
  };
  const desktop = new DockerDesktop({ name: "omega-cu-guard-stop", runner, readyPollMs: 1, apps: { editor: ["xedit"] } });
  cleanups.push(async () => { display.failRemoval = false; await desktop.stop(); });
  await desktop.start();
  captured.hosts.length = 0;
  await desktop.openViewer();
  const host = captured.hosts[0] as ControlHost;
  const opening = desktop.perform({ type: "open_app", app: "editor" }).catch((error: unknown) => error);
  await until(() => display.started, "the editor's start");
  const taking = host.onControl!("you");
  expect(await opening).toMatchObject({ reason: "person_in_control" });
  await taking;
  await until(() => display.active === "100", "the keyboard back at the person's window");
  return { desktop, display, host };
}

describe("a focus guard across a Docker desktop Stop that fails", () => {
  it("gives the keyboard back to the person's window when an app takes it after the failed Stop", async () => {
    const { desktop, display } = await dockerAfterTakeOver();
    // The guard runs before the Stop: it gives the keyboard back from a window that takes it.
    display.active = "300";
    await until(() => display.active === "100", "the guard to give the keyboard back before the Stop");
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
    expect(desktop.isRunning()).toBe(true);
    display.active = "300";
    await until(() => display.active === "100", "the guard to give the keyboard back after the failed Stop");
  });

  it("does not start a guard again that the person's input ended before the Stop", async () => {
    const { desktop, display, host } = await dockerAfterTakeOver();
    await host.onPersonInput!();
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
    const activates = display.activates.length;
    display.active = "300";
    await delay(400);
    expect(display.active).toBe("300");
    expect(display.activates).toHaveLength(activates);
  });

  it("does not start a guard again that Hand back ended before the Stop", async () => {
    const { desktop, display, host } = await dockerAfterTakeOver();
    await host.onControl!("agent");
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
    const activates = display.activates.length;
    display.active = "300";
    await delay(400);
    expect(display.active).toBe("300");
    expect(display.activates).toHaveLength(activates);
  });

  it("does not carry a guard into a desktop started after a Stop that succeeded", async () => {
    const { desktop, display } = await dockerAfterTakeOver();
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
    display.failRemoval = false;
    await desktop.stop();
    await desktop.start();
    const activates = display.activates.length;
    display.active = "300";
    await delay(400);
    expect(display.activates).toHaveLength(activates);
  });
});

describe("a focus guard across a sandbox desktop Stop that fails", () => {
  it("gives the keyboard back to the person's window when an app takes it after the failed Stop", async () => {
    let active = "1";
    const exec: SandboxExec = async (command, args) => {
      let out = "";
      if (command === "xdotool") {
        if (args[0] === "getdisplaygeometry") out = "1280 800";
        if (args[0] === "getactivewindow") out = active;
        if (args[0] === "getwindowpid") out = args[1] === "1" ? "101" : "202";
        if (args[0] === "search" && args.includes("--onlyvisible")) out = "1";
        if (args[0] === "windowactivate") active = args[1]!;
      }
      if (command === "xedit") setTimeout(() => { active = "9"; }, 100);
      return { exitCode: 0, stdout: new TextEncoder().encode(out), stderr: "" };
    };
    const desktop = new SandboxComputerDesktop({
      apps: { editor: ["xedit"] }, exec,
      viewer: async () => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "http://127.0.0.1:1/v/t", close: async () => undefined })
    });
    const control = new PersonControl({ releases: inputReleasesOf(desktop) });
    guardInputWhilePersonInControl(desktop, control);
    await desktop.start();
    await desktop.openViewer!();
    const opening = desktop.perform({ type: "open_app", app: "editor" }).catch((error: unknown) => error);
    await delay(20);
    const taking = control.onControl("you");
    expect(await opening).toMatchObject({ reason: "person_in_control" });
    await taking;
    expect(active).toBe("1");
    // The guard runs before the Stop: it gives the keyboard back from a window that takes it.
    active = "9";
    await until(() => active === "1", "the guard to give the keyboard back before the Stop");
    // A release that fails leaves the Stop unable to confirm that nothing is held: it fails and the desktop stays live.
    await expect(inputReleasesOf(desktop).release(async () => { throw new Error("display unavailable"); }, ["mouseup", "1"])).rejects.toThrow();
    cleanups.push(() => desktop.stop());
    await expect(desktop.stop()).rejects.toThrow(/release is unconfirmed/);
    expect(desktop.isRunning()).toBe(true);
    active = "9";
    await until(() => active === "1", "the guard to give the keyboard back after the failed Stop");
  });
});

describe("a focus guard started again after a failed stop", () => {
  it("gives the keyboard back to the person's window it last kept, and ends at the person's input", async () => {
    vi.useFakeTimers();
    try {
      let active = "1";
      const restores: (string | undefined)[] = [];
      const io = {
        active: async () => active,
        start: async () => undefined,
        restore: async (window: string | undefined) => { restores.push(window); if (window !== undefined) active = window; },
        windows: async () => new Set(["1", "2"])
      };
      const guards = new FocusGuards();
      const control = new PersonControl();
      const action = control.run(undefined, (signal) => startKeepingFocus(io, signal, guards.host())).catch(() => undefined);
      setTimeout(() => { control.onControl("you")?.catch(() => undefined); }, 100);
      await vi.advanceTimersByTimeAsync(2_100);
      await action;
      // The person picks their other window before the stop.
      active = "2";
      await vi.advanceTimersByTimeAsync(200);
      const restart = await guards.end();
      restart();
      active = "9";
      await vi.advanceTimersByTimeAsync(200);
      expect(restores).toEqual(["2"]);
      await control.onPersonInput();
      (await guards.end())();
      active = "9";
      await vi.advanceTimersByTimeAsync(2_000);
      expect(restores).toEqual(["2"]);
      await guards.end();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
