import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { openedApp } from "./test-desktop.test-support.js";

/**
 * A Docker desktop whose action timed out is stopped: its container is being removed, so the focus guards an app start left after
 * Take over end with it, and a Stop whose removal retry fails does not start them again (a failed Stop of a live desktop does, see
 * desktop-guard-failed-stop.test.ts). Each guard command goes through the desktop's exec, which the test records: a stub runner, no X server.
 */
const captured = vi.hoisted(() => ({ hosts: [] as unknown[] }));
vi.mock("./vnc-tunnel.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vnc-tunnel.js")>();
  return {
    ...actual,
    openVncViewer: vi.fn(async (host: unknown) => {
      captured.hosts.push(host);
      return { protocol: "vnc" as const, host: "127.0.0.1", port: 5900, password: "Abcd2345", url: "stub-viewer", close: async () => undefined };
    })
  };
});

type ControlHost = VncViewerHost & { readonly onControl?: (who: "you" | "agent") => Promise<void> | void | undefined };
type Exec = (argv: readonly string[], options?: unknown) => Promise<CommandResult>;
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
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

/**
 * A desktop with a focus guard running after Take over; `docker rm` fails while `failRemoval` is set, `scrot` times out, and a
 * `getactivewindow` sent while `holdLooks` is set answers at the test's cleanup.
 */
async function guardedDesktop() {
  const display = { active: "100" as string | undefined, failRemoval: true, started: false, holdLooks: false, held: [] as (() => void)[] };
  const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
  const runner: CommandRunner = async (argv) => {
    if (argv[1] === "rm") return display.failRemoval ? { ...ok, code: 1, stderr: "daemon busy" } : ok;
    if (argv[1] !== "exec") return ok;
    if (argv.includes("scrot")) return { ...ok, code: null, timedOut: true };
    if (openedApp(argv) !== undefined) {
      display.started = true;
      setTimeout(() => { display.active = "200"; }, 100);
      return ok;
    }
    const at = argv.indexOf(XDOTOOL_PATH);
    if (at < 0) return ok;
    const args = argv.slice(at + 1);
    const out = (text: string) => ({ ...ok, stdout: new TextEncoder().encode(`${text}\n`) });
    if (args[0] === "getactivewindow" && display.holdLooks) return new Promise((resolve) => { display.held.push(() => resolve(out(display.active ?? ""))); });
    if (args[0] === "getactivewindow") return display.active === undefined ? { ...ok, code: 1 } : out(display.active);
    if (args[0] === "search" && args.includes("--onlyvisible")) return out("100");
    if (args[0] === "getwindowpid") return out(args[1] === "100" ? "101" : "202");
    if (args[0] === "windowactivate") display.active = args.at(-1);
    return ok;
  };
  const desktop = new DockerDesktop({ name: "omega-cu-timeout-guards", runner, readyPollMs: 1, apps: { editor: ["xedit"] } });
  cleanups.push(async () => {
    display.holdLooks = false;
    for (const release of display.held.splice(0)) release();
    display.failRemoval = false;
    await desktop.stop();
  });
  await desktop.start();
  // Every guard look is a `getactivewindow` the desktop's exec is asked for, whether or not it reaches the runner.
  const looks: number[] = [];
  const target = desktop as unknown as { exec: Exec };
  const exec = target.exec.bind(desktop);
  target.exec = (argv, options) => {
    if (argv[0] === XDOTOOL_PATH && argv[1] === "getactivewindow") looks.push(Date.now());
    return exec(argv, options);
  };
  captured.hosts.length = 0;
  await desktop.openViewer();
  const host = captured.hosts[0] as ControlHost;
  const opening = desktop.perform({ type: "open_app", app: "editor" }).catch((error: unknown) => error);
  await waitFor(() => display.started, "the editor's start");
  const taking = host.onControl!("you");
  expect(await opening).toMatchObject({ reason: "person_in_control" });
  await taking;
  await waitFor(() => display.active === "100", "the keyboard back at the person's window");
  // The guard is running: it looks again within its fast poll.
  const before = looks.length;
  await waitFor(() => looks.length > before, "a focus guard look");
  return { desktop, display, looks };
}

describe("focus guards of a Docker desktop whose action timed out", () => {
  it("end at the timeout and look at the stopped desktop no more", async () => {
    const { desktop, looks } = await guardedDesktop();
    await expect(desktop.screenshot()).rejects.toThrow(/timed out; container termination is unconfirmed/);
    expect(desktop.isRunning()).toBe(false);
    await delay(50); // a look that was running at the timeout settles
    const after = looks.length;
    await delay(600);
    expect(looks.length).toBe(after);
  });

  it("do not start again after a Stop whose removal retry fails", async () => {
    const { desktop, looks } = await guardedDesktop();
    await expect(desktop.screenshot()).rejects.toThrow(/timed out; container termination is unconfirmed/);
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal of the timed-out desktop container/);
    expect(desktop.isRunning()).toBe(false);
    const after = looks.length;
    await delay(600);
    expect(looks.length).toBe(after);
  });

  it("do not start again a guard whose look was running at the timeout, after a Stop whose removal retry fails", async () => {
    const { desktop, display, looks } = await guardedDesktop();
    display.holdLooks = true;
    await waitFor(() => display.held.length > 0, "a guard look held in the container");
    await expect(desktop.screenshot()).rejects.toThrow(/timed out; container termination is unconfirmed/);
    // The Stop comes while the guard waits for its held look, so the Stop counts that guard among those it ended.
    await expect(desktop.stop()).rejects.toThrow(/could not confirm removal of the timed-out desktop container/);
    const after = looks.length;
    await delay(600);
    expect(looks.length).toBe(after);
  });
});
