import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "./command-runner.js";
import { DockerDesktop } from "./docker-desktop.js";
import { XDOTOOL_PATH } from "./input-session.js";
import { guardInputWhilePersonInControl } from "./machine-desktop.js";
import { inputReleasesOf, SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import type { VncViewerHost } from "./vnc-tunnel.js";
import { PersonControl } from "./xdotool-input.js";
import { openedApp } from "./test-desktop.test-support.js";

/**
 * The focus guards an app start left after Take over stay up while a Stop is attempted: an app window that takes the keyboard while the
 * Docker container's removal (or the sandbox's input release) runs is given back to the person's window. They end once the Stop commits,
 * and run no command after it resolves; a Stop that fails leaves them running with no gap.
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

type ControlHost = VncViewerHost & { readonly onControl?: (who: "you" | "agent") => Promise<void> | void | undefined };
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

/** A Docker desktop whose `docker rm` takes 400 ms and fails while `failRemoval` is set; the editor's window maps 100 ms after its start. */
async function dockerAfterTakeOver() {
  const display = { active: "100" as string | undefined, failRemoval: true, removing: false, started: false, looks: 0, activates: [] as string[] };
  const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
  const runner: CommandRunner = async (argv) => {
    if (argv[1] === "rm") {
      display.removing = true;
      await delay(400);
      display.removing = false;
      return display.failRemoval ? { ...ok, code: 1, stderr: "daemon busy" } : ok;
    }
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
    if (args[0] === "getactivewindow") { display.looks += 1; return display.active === undefined ? { ...ok, code: 1 } : out(display.active); }
    if (args[0] === "search" && args.includes("--onlyvisible")) return out("100");
    if (args[0] === "getwindowpid") return out(args[1] === "100" ? "101" : "202");
    if (args[0] === "windowactivate") { display.active = args.at(-1); display.activates.push(args.at(-1)!); }
    return ok;
  };
  const desktop = new DockerDesktop({ name: "omega-cu-guard-during-stop", runner, readyPollMs: 1, apps: { editor: ["xedit"] } });
  cleanups.push(async () => { display.failRemoval = false; await desktop.stop(); });
  await desktop.start();
  captured.hosts.length = 0;
  await desktop.openViewer();
  const host = captured.hosts[0] as ControlHost;
  const opening = desktop.perform({ type: "open_app", app: "editor" }).catch((error: unknown) => error);
  await waitFor(() => display.started, "the editor's start");
  const taking = host.onControl!("you");
  expect(await opening).toMatchObject({ reason: "person_in_control" });
  await taking;
  await waitFor(() => display.active === "100", "the keyboard back at the person's window");
  return { desktop, display };
}

describe("a focus guard while a Docker desktop Stop removes the container", () => {
  it("gives the keyboard back to the person's window when an app takes it during a removal that then fails, and keeps running after it", async () => {
    const { desktop, display } = await dockerAfterTakeOver();
    const stopping = desktop.stop();
    stopping.catch(() => undefined);
    await waitFor(() => display.removing, "the container's removal");
    display.active = "300";
    await waitFor(() => !display.removing || display.active === "100", "the guard or the removal's end");
    expect(display.removing).toBe(true);
    expect(display.active).toBe("100");
    await expect(stopping).rejects.toThrow(/could not confirm removal/);
    display.active = "300";
    await waitFor(() => display.active === "100", "the guard to give the keyboard back after the failed Stop");
  });

  it("gives the keyboard back during a removal that succeeds, and runs no command once the Stop resolved", async () => {
    const { desktop, display } = await dockerAfterTakeOver();
    display.failRemoval = false;
    const stopping = desktop.stop();
    await waitFor(() => display.removing, "the container's removal");
    display.active = "300";
    await waitFor(() => !display.removing || display.active === "100", "the guard or the removal's end");
    expect(display.active).toBe("100");
    await stopping;
    const looks = display.looks;
    const activates = display.activates.length;
    display.active = "300";
    await delay(300);
    expect(display.looks).toBe(looks);
    expect(display.activates).toHaveLength(activates);
  });
});

describe("a focus guard while a sandbox desktop Stop releases held input", () => {
  it("gives the keyboard back to the person's window when an app takes it during a release that then fails, and keeps running after it", async () => {
    const state = { active: "1", releasing: false };
    const exec: SandboxExec = async (command, args) => {
      let out = "";
      if (command === "xdotool") {
        if (args[0] === "getdisplaygeometry") out = "1280 800";
        if (args[0] === "getactivewindow") out = state.active;
        if (args[0] === "getwindowpid") out = args[1] === "1" ? "101" : "202";
        if (args[0] === "search" && args.includes("--onlyvisible")) out = "1";
        if (args[0] === "windowactivate") state.active = args[1]!;
      }
      if (command === "xedit") setTimeout(() => { state.active = "9"; }, 100);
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
    expect(state.active).toBe("1");
    // A release that fails twice is retried by the Stop: that retry takes 400 ms and fails.
    let tries = 0;
    const release = async () => {
      tries += 1;
      if (tries <= 2) throw new Error("display unavailable");
      state.releasing = true;
      await delay(400);
      state.releasing = false;
      throw new Error("display unavailable");
    };
    await expect(inputReleasesOf(desktop).release(release, ["mouseup", "1"])).rejects.toThrow();
    cleanups.push(() => desktop.stop());
    const stopping = desktop.stop();
    stopping.catch(() => undefined);
    await waitFor(() => state.releasing, "the Stop's release");
    state.active = "9";
    await waitFor(() => !state.releasing || state.active === "1", "the guard or the release's end");
    expect(state.releasing).toBe(true);
    expect(state.active).toBe("1");
    await expect(stopping).rejects.toThrow(/release is unconfirmed/);
    expect(desktop.isRunning()).toBe(true);
    state.active = "9";
    await waitFor(() => state.active === "1", "the guard to give the keyboard back after the failed Stop");
  });
});
