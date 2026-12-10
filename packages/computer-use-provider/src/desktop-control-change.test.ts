import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComputerDesktop } from "./index.js";
import { DockerDesktop } from "./docker-desktop.js";
import { createMachineDesktop, guardInputWhilePersonInControl } from "./machine-desktop.js";
import { inputReleasesOf, SandboxComputerDesktop } from "./sandbox-desktop.js";
import { TEST_PNG } from "./test-desktop.test-support.js";
import { openVncViewer } from "./vnc-tunnel.js";
import { PersonControl } from "./xdotool-input.js";

// Replace only the browser/VNC endpoint: the viewer callback and its connection to the public desktop are real.
vi.mock("./vnc-tunnel.js", async (original) => ({
  ...await original<typeof import("./vnc-tunnel.js")>(),
  openVncViewer: vi.fn(async () => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "fixture", close: async () => {} }))
}));

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.clearAllMocks(); }
});

async function start(backend: "Docker" | "machine"): Promise<{ desktop: ComputerDesktop; close(): Promise<unknown> }> {
  if (backend === "Docker") {
    const desktop = new DockerDesktop({ runner: async (args) => ({
      code: 0, stdout: args.includes("scrot") ? TEST_PNG : new Uint8Array(), stderr: "", timedOut: false
    }) });
    cleanups.push(() => desktop.stop());
    await desktop.start();
    return { desktop, close: () => desktop.stop() };
  }
  const dir = await mkdtemp(join(tmpdir(), "omega-control-test-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const dockerBinary = join(dir, "docker");
  await writeFile(dockerBinary, '#!/bin/sh\ncase "$*" in *omega-desktop-wait*) printf "1280 800\\n";; esac\n', { mode: 0o700 });
  const machine = await createMachineDesktop({ dockerBinary, driver: {
    kind: "fixture", isolationClass: "container",
    async provision({ machineId }) { return { machineId, providerRef: "control-test", running: true }; },
    async probe() { return { running: true, exists: true }; },
    async terminate() {}
  } });
  cleanups.push(machine.close);
  return machine;
}

it("does not publish an unfinished or failed Take over, but publishes a successful retry", async () => {
  let unknown = true;
  const control = new PersonControl({ inputUnknown: () => unknown });
  const taking = control.onControl("you");
  const seen: string[] = [];
  const you = control.waitForControl("you").then(() => seen.push("you"));
  const agent = control.waitForControl("agent").then(() => seen.push("agent"));
  await expect(taking).rejects.toMatchObject({ cannotHandOver: true });
  await nextTurn();
  expect(seen).toEqual([]);
  unknown = false;
  await control.onControl("you");
  await you;
  expect(seen).toEqual(["you"]);
  control.onControl("agent");
  await agent;
});

it("rejects a Take over settling after Hand back and session replacement", async () => {
  const control = new PersonControl();
  let release!: () => void;
  const action = control.run(undefined, () => new Promise<void>(resolve => { release = resolve; }));
  const taking = control.onControl("you");
  const old = control.waitForControl("you");
  control.onControl("agent");
  control.close();
  await expect(old).rejects.toMatchObject({ name: "AbortError" });
  control.open();
  let seen = false;
  const fresh = control.waitForControl("you").then(() => { seen = true; });
  release();
  await expect(taking).rejects.toMatchObject({ name: "AbortError" });
  await action;
  await nextTurn();
  expect(seen).toBe(false);
  await control.onControl("you");
  await fresh;
});

it("acknowledges concurrent equivalent Take overs and does not publish one superseded by Hand back", async () => {
  const control = new PersonControl();
  const first = control.onControl("you");
  const duplicate = control.onControl("you");
  await Promise.all([first, duplicate, control.waitForControl("you")]);
  control.onControl("agent");
  const cancelled = control.onControl("you");
  control.onControl("agent");
  await cancelled;
  expect(control.personInControl).toBe(false);
});

it("keeps ownership and Hand back waits on failed stop, but cancels waits at machine disposal", async () => {
  const { desktop, close } = await start("machine");
  if (!(desktop instanceof SandboxComputerDesktop)) throw new Error("expected the built-in machine desktop");
  const viewer = await desktop.openViewer!();
  cleanups.push(() => viewer.close());
  const report = vi.mocked(openVncViewer).mock.calls[0]![0].onControl!;
  await report("you");
  const handBack = desktop.waitForControl!("agent");
  const releases = inputReleasesOf(desktop);
  await expect(releases.release(async () => { throw new Error("display unavailable"); }, ["mouseup", "1"])).rejects.toThrow();
  await expect(desktop.stop()).rejects.toThrow(/release is unconfirmed/);
  await desktop.waitForControl!("you");
  await expect(desktop.perform({ type: "key", keys: "Return" })).rejects.toMatchObject({ reason: "person_in_control" });
  await report("agent");
  await handBack;
  const disposed = expect(desktop.waitForControl!("you")).rejects.toMatchObject({ name: "AbortError" });
  await expect(close()).resolves.toMatchObject({ closed: false, removed: { desktop: false, machine: true } });
  await disposed;
  await expect(desktop.waitForControl!("agent")).rejects.toMatchObject({ name: "AbortError" });
});

it("keeps Docker ownership and Hand back waits on a failed stop, and accepts a Take over after it", async () => {
  let failRemoval = true;
  const desktop = new DockerDesktop({ runner: async (args) => (args[1] === "rm" && failRemoval
    ? { code: 1, stdout: new Uint8Array(), stderr: "daemon busy", timedOut: false }
    : { code: 0, stdout: args.includes("scrot") ? TEST_PNG : new Uint8Array(), stderr: "", timedOut: false }) });
  cleanups.push(() => { failRemoval = false; return desktop.stop(); });
  await desktop.start();
  const viewer = await desktop.openViewer();
  cleanups.push(() => viewer.close());
  const report = vi.mocked(openVncViewer).mock.calls[0]![0].onControl!;
  await report("you");
  const handBack = desktop.waitForControl("agent");
  await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
  expect(desktop.isRunning()).toBe(true);
  await desktop.waitForControl("you");
  await expect(desktop.perform({ type: "key", keys: "Return" })).rejects.toMatchObject({ reason: "person_in_control" });
  await report("agent");
  await handBack;
  await expect(desktop.stop()).rejects.toThrow(/could not confirm removal/);
  await report("you");
  await desktop.waitForControl("you");
  await report("agent");
  failRemoval = false;
  const closed = expect(desktop.waitForControl("you")).rejects.toMatchObject({ name: "AbortError" });
  await desktop.stop();
  await closed;
});

it("keeps a live control session when a start overlapping a stop is rolled back by a failed release", async () => {
  const exec = async (_command: string, args: readonly string[]) => ({
    exitCode: 0, stdout: new TextEncoder().encode(args[0] === "getdisplaygeometry" ? "1280 800" : ""), stderr: ""
  });
  const desktop = new SandboxComputerDesktop({ exec, viewer: async () => ({ protocol: "vnc", host: "127.0.0.1", port: 5900, password: "Abcd2345", close: async () => undefined }) });
  const control = new PersonControl({ releases: inputReleasesOf(desktop) });
  guardInputWhilePersonInControl(desktop, control);
  await desktop.start();
  await desktop.stop();
  const starting = desktop.start();
  const stopping = desktop.stop();
  await starting;
  await expect(inputReleasesOf(desktop).release(async () => { throw new Error("display unavailable"); }, ["mouseup", "1"])).rejects.toThrow();
  await expect(stopping).rejects.toThrow(/release is unconfirmed/);
  expect(desktop.isRunning()).toBe(true);
  await control.waitForControl("agent");
  // The session is live: the Take over is refused for the release that is still unconfirmed, as on a desktop that did not stop.
  await expect(control.onControl("you")).rejects.toMatchObject({ name: "InputReleaseUnconfirmedError" });
});

it("starts a fresh Docker control session that an old viewer cannot change", async () => {
  const { desktop, close } = await start("Docker");
  const viewer = await desktop.openViewer!();
  cleanups.push(() => viewer.close());
  const report = vi.mocked(openVncViewer).mock.calls[0]![0].onControl!;
  await report("you");
  const pending = expect(desktop.waitForControl!("agent")).rejects.toMatchObject({ name: "AbortError" });
  await close();
  await pending;
  await desktop.start();
  await expect(report("you")).rejects.toMatchObject({ name: "AbortError" });
  await desktop.waitForControl!("agent");
});

describe.each(["Docker", "machine"] as const)("%s desktop control waits", (backend) => {
  it("observes Take over and Hand back in order, without losing a Hand back that already happened", async () => {
    const { desktop } = await start(backend);
    const viewer = await desktop.openViewer!();
    cleanups.push(() => viewer.close());
    const report = vi.mocked(openVncViewer).mock.calls[0]![0].onControl!;
    const seen: string[] = [];
    const takeover = desktop.waitForControl!("you").then(() => seen.push("Take over"));
    await report("agent"); // A duplicate initial report is not a Take over.
    await nextTurn();
    expect(seen).toEqual([]);
    await report("you");
    await takeover;
    await expect(desktop.perform({ type: "key", keys: "Return" })).rejects.toMatchObject({ reason: "person_in_control" });
    const handback = desktop.waitForControl!("agent").then(() => seen.push("Hand back"));
    await report("you");
    await nextTurn();
    expect(seen).toEqual(["Take over"]);
    await report("agent");
    await handback;
    expect(seen).toEqual(["Take over", "Hand back"]);
    // The SDK caller may begin waiting after it handles the refused input, by which time control has already returned.
    await desktop.waitForControl!("agent");
  });

  it("aborts one caller's wait without cancelling the other caller's Take over notification", async () => {
    const { desktop } = await start(backend);
    const viewer = await desktop.openViewer!();
    cleanups.push(() => viewer.close());
    const controller = new AbortController();
    const cancelled = desktop.waitForControl!("you", controller);
    const plain = new AbortController();
    const plainCancelled = desktop.waitForControl!("you", { signal: plain.signal });
    const waiting = desktop.waitForControl!("you");
    const reason = new Error("caller stopped waiting");
    const rejected = expect(cancelled).rejects.toBe(reason);
    controller.abort(reason);
    await rejected;
    const plainReason = new Error("plain options caller stopped waiting");
    const plainRejected = expect(plainCancelled).rejects.toBe(plainReason);
    plain.abort(plainReason);
    await plainRejected;
    await vi.mocked(openVncViewer).mock.calls[0]![0].onControl!("you");
    await waiting;
  });

  it("releases outstanding waits on desktop close instead of carrying them into another session", async () => {
    const { desktop, close } = await start(backend);
    const pending = desktop.waitForControl!("you");
    const outcome = pending.then(() => "resolved", () => "rejected");
    expect(await Promise.race([outcome, nextTurn().then(() => "pending")])).toBe("pending");
    await close();
    expect(await outcome).toBe("rejected");
    await expect(desktop.waitForControl!("agent")).rejects.toThrow();
  });
});
