import { describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import { ComputerFileTransferError } from "./file-transfer.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { ComputerDesktopError } from "./sandbox-provider-exec.js";
import { makePng } from "./screen-scale.test-support.js";

/**
 * Desktop UX round 6: the desktop waits for what the screen shows. `waitForStill` resolves when consecutive screenshots stop
 * changing for `stableMs` and rejects with a typed timeout; `waitForWindow` waits for a window title; a missing download names
 * the next step; `close()` says whether the teardown finished. The live check against a real terminal is desktop-wait.docker.test.ts.
 */
type ExecResult = Awaited<ReturnType<SandboxExec>>;
const ok = (stdout: string | Uint8Array = ""): ExecResult => ({ exitCode: 0, stdout: typeof stdout === "string" ? new TextEncoder().encode(stdout) : stdout, stderr: "" });
const frame = (shade: number): Uint8Array => makePng(8, 8, () => [shade, 20, 30]);

/** A desktop over a fake exec whose n-th screenshot (from 0) is `frameAt(n)`; it counts concurrent screenshots. */
function screenDesktop(frameAt: (index: number) => Uint8Array, titlesAt: (poll: number) => string[] = () => []) {
  const state = { shots: 0, inFlight: 0, maxInFlight: 0, titlePolls: 0 };
  let current = frame(0);
  const exec: SandboxExec = async (command, args) => {
    if (command === "xdotool" && args[0] === "getdisplaygeometry") return ok("1280 800\n");
    if (command === "scrot") {
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      current = frameAt(state.shots);
      state.shots += 1;
      state.inFlight -= 1;
      return ok();
    }
    if (command === "cat") return ok(current);
    if (command === "xdotool" && args[0] === "search") {
      const titles = titlesAt(state.titlePolls);
      state.titlePolls += 1;
      return ok(titles.map((_title, index) => `${index + 1}`).join(" "));
    }
    if (command === "xdotool" && args[0] === "getwindowname") return ok(`${titlesAt(state.titlePolls - 1)[Number(args[1]) - 1] ?? ""}\n`);
    return ok();
  };
  const desktop = new SandboxComputerDesktop({ exec });
  return { desktop, state };
}

async function rejection(promise: Promise<unknown>): Promise<Error & { reason?: string }> {
  try { await promise; } catch (cause) { return cause as Error & { reason?: string }; }
  throw new Error("expected a rejection");
}

describe("waitForStill", () => {
  it("resolves once the screen has stopped changing for stableMs, and says how long it waited", async () => {
    // Four different frames, then the same one.
    const { desktop, state } = screenDesktop((index) => frame(index < 4 ? index : 4));
    await desktop.start();
    const started = performance.now();
    const outcome = await desktop.waitForStill({ timeoutMs: 5000, stableMs: 60, intervalMs: 5 });
    const elapsed = performance.now() - started;
    expect(outcome.screenshots).toBe(state.shots);
    expect(outcome.screenshots).toBeGreaterThanOrEqual(6);
    expect(outcome.stableMs).toBeGreaterThanOrEqual(60);
    expect(outcome.waitedMs).toBeGreaterThanOrEqual(60);
    expect(outcome.waitedMs).toBeLessThanOrEqual(elapsed + 5);
  });

  it("does not resolve while the screen keeps changing, and rejects with a typed timeout", async () => {
    const { desktop } = screenDesktop((index) => frame(index % 250));
    await desktop.start();
    const error = await rejection(desktop.waitForStill({ timeoutMs: 120, stableMs: 40, intervalMs: 5 }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect(error.name).toBe("ComputerDesktopError");
    expect(error.reason).toBe("wait_timeout");
    expect(error.message).toMatch(/did not stay still for 40 ms within 120 ms\. Check that nothing on the screen keeps changing, or raise timeoutMs\.$/u);
    expect(error.message).not.toMatch(/\/home\/|\/tmp\/|\/srv\//u);
  });

  it("with stableMs 0 resolves on the second identical screenshot", async () => {
    const { desktop } = screenDesktop(() => frame(7));
    await desktop.start();
    const outcome = await desktop.waitForStill({ stableMs: 0, intervalMs: 1 });
    expect(outcome.screenshots).toBe(2);
  });

  it("takes one screenshot at a time, so it never polls faster than the screenshot path allows", async () => {
    const { desktop, state } = screenDesktop(() => frame(1));
    await desktop.start();
    await desktop.waitForStill({ stableMs: 20, intervalMs: 0 });
    expect(state.maxInFlight).toBe(1);
  });

  it("rejects at timeoutMs even while a screenshot is still being taken", async () => {
    const exec: SandboxExec = async (command, args) => {
      if (command === "xdotool" && args[0] === "getdisplaygeometry") return ok("1280 800\n");
      if (command === "scrot") await new Promise((resolve) => setTimeout(resolve, 400));
      return ok(frame(1));
    };
    const desktop = new SandboxComputerDesktop({ exec });
    await desktop.start();
    const started = performance.now();
    const error = await rejection(desktop.waitForStill({ timeoutMs: 100, stableMs: 10 }));
    expect(error.reason).toBe("wait_timeout");
    expect(performance.now() - started).toBeLessThan(300);
  });

  it("stops when its signal aborts", async () => {
    const { desktop } = screenDesktop((index) => frame(index % 250));
    await desktop.start();
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("stop waiting")), 30);
    await expect(desktop.waitForStill({ timeoutMs: 5000, stableMs: 1000, intervalMs: 5, signal: controller.signal })).rejects.toThrow("stop waiting");
  });

  it("refuses options that cannot be met, and a desktop that has not started", async () => {
    const { desktop } = screenDesktop(() => frame(1));
    await expect(desktop.waitForStill()).rejects.toThrow(/start/u);
    await desktop.start();
    await expect(desktop.waitForStill({ timeoutMs: 0 })).rejects.toThrow(RangeError);
    await expect(desktop.waitForStill({ stableMs: -1 })).rejects.toThrow(RangeError);
    await expect(desktop.waitForStill({ timeoutMs: 100, stableMs: 200 })).rejects.toThrow(/stableMs/u);
    await expect(desktop.waitForStill({ timeoutMs: Number.NaN })).rejects.toThrow(RangeError);
  });
});

describe("waitForWindow", () => {
  it("resolves with the title when a visible window title contains the text", async () => {
    const { desktop, state } = screenDesktop(() => frame(1), (poll) => (poll < 3 ? ["Omega desktop"] : ["Omega desktop", "Terminal"]));
    await desktop.start();
    const outcome = await desktop.waitForWindow("Terminal", { timeoutMs: 2000, intervalMs: 5 });
    expect(outcome.title).toBe("Terminal");
    expect(state.titlePolls).toBeGreaterThanOrEqual(4);
  });

  it("rejects with the typed timeout when no title matches", async () => {
    const { desktop } = screenDesktop(() => frame(1), () => ["Omega desktop"]);
    await desktop.start();
    const error = await rejection(desktop.waitForWindow("Terminal", { timeoutMs: 80, intervalMs: 5 }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect(error.reason).toBe("wait_timeout");
    expect(error.message).toMatch(/no window titled "Terminal" appeared within 80 ms\. Check the app started, or raise timeoutMs\.$/u);
  });
});

describe("a download of a missing file", () => {
  it("keeps the plain sentence and adds the next step, with no host path", async () => {
    const exec: SandboxExec = async (command, args) => {
      if (command === "xdotool" && args[0] === "getdisplaygeometry") return ok("1280 800\n");
      return { exitCode: 13, stdout: new Uint8Array(), stderr: "" };
    };
    const desktop = new SandboxComputerDesktop({ exec });
    await desktop.start();
    const error = await rejection(desktop.downloadFile("walk/missing.txt"));
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect(error.reason).toBe("not_found");
    expect(error.message).toBe("walk/missing.txt was not found in the desktop workspace; upload it first with uploadFile");
  });
});

describe("close() of a machine desktop", () => {
  function standIns(options: { stopFails?: boolean } = {}) {
    const driver: MachineDriver = {
      kind: "stand-in", isolationClass: "container",
      async provision(request) { return { machineId: request.machineId, providerRef: "ref-1", running: true } satisfies MachineHandle; },
      async probe() { return { running: true, exists: true }; },
      async terminate() { /* released */ }
    };
    const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
    const provider = {
      kind: "machine-exec",
      async createWorkspace() { return workspace; },
      async exec() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false }; },
      async collectArtifacts() { return []; },
      async destroyWorkspace() { /* removed */ }
    } as unknown as SandboxProvider;
    const desktop = {
      async start() { /* started */ },
      async stop() { if (options.stopFails) throw new Error("stop failed"); }
    };
    return { driver, provider, desktop };
  }

  it("resolves to { closed: true } when the desktop, the workspace and the machine are gone, and again on a second call", async () => {
    const { driver, provider, desktop } = standIns();
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 });
    const expected = { closed: true, removed: { desktop: true, workspace: true, machine: true } };
    expect(await made.close()).toEqual(expected);
    expect(await made.close()).toEqual(expected);
  });

  it("resolves to { closed: false } when a teardown step failed, so a caller can check the leftovers", async () => {
    const { driver, provider, desktop } = standIns({ stopFails: true });
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 });
    expect(await made.close()).toEqual({ closed: false, removed: { desktop: false, workspace: true, machine: true } });
  });
});
