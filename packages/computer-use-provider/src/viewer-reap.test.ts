import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CommandResult } from "./command-runner.js";
import { openBrowserViewer, type BrowserViewer, type ViewerBridgeOptions } from "./viewer-bridge.js";
import { clientFrame, delay, get, readPage, watch, webSocket, type Watched } from "./viewer.test-support.js";
import { openVncViewer } from "./vnc-tunnel.js";

/** Idle and half-open connections are reaped, a tunnel that ignores SIGTERM is killed, and repeated open and close cycles leave nothing behind. */
const viewers: BrowserViewer[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const viewer of viewers.splice(0)) await viewer.close();
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

function spawnChild(command: string, args: string[]): ChildProcess {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  return child;
}

async function connected(spawnTunnel: () => ChildProcess, extra: Partial<ViewerBridgeOptions> = {}, onFrame?: Parameters<typeof watch>[2]): Promise<{ viewer: BrowserViewer; client: Watched }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel, ...extra });
  viewers.push(viewer);
  const { session } = readPage((await get(viewer.url)).body);
  const accepted = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${session}` });
  expect(accepted.status).toBe(101);
  return { viewer, client: watch(accepted.socket, accepted.rest, onFrame) };
}

describe("a silent client", () => {
  it("is closed with 1001 after two missed pings, and its tunnel exits", async () => {
    let tunnel: ChildProcess | undefined;
    const { client } = await connected(() => (tunnel = spawnChild("cat", [])), { pingIntervalMs: 50 });
    expect(await client.closedWithin(300)).toBe(true);
    expect(client.closeCode()).toBe(1001);
    await delay(100);
    expect(exited(tunnel!)).toBe(true);
  });

  it("stays open while it answers pings with pongs", async () => {
    const holder: { client?: Watched } = {};
    const { client } = await connected(() => spawnChild("cat", []), { pingIntervalMs: 50 }, (entry) => {
      if (entry.opcode === 0x9) holder.client?.socket.write(clientFrame(0x8a, entry.payload));
    });
    holder.client = client;
    expect(await client.closedWithin(400)).toBe(false);
    expect(client.frames().some((entry) => entry.opcode === 0x9)).toBe(true);
  });
});

describe("a connection that never upgrades", () => {
  it("is destroyed after the handshake timeout", async () => {
    const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => { throw new Error("not used"); }, handshakeTimeoutMs: 100 });
    viewers.push(viewer);
    const socket = connect({ host: "127.0.0.1", port: viewer.port });
    socket.on("error", () => undefined);
    const closed = new Promise<boolean>((resolve) => socket.once("close", () => resolve(true)));
    expect(await Promise.race([closed, delay(600).then(() => false)])).toBe(true);
    socket.destroy();
  });
});

describe("a tunnel that ignores SIGTERM", () => {
  const stubborn = () => spawnChild("sh", ["-c", 'trap "" TERM; exec cat']);

  it("is killed with SIGKILL by the time close() resolves", async () => {
    let tunnel: ChildProcess | undefined;
    await connected(() => (tunnel = stubborn()));
    await delay(100);
    await viewers[0]!.close();
    expect(tunnel!.signalCode).toBe("SIGKILL");
  }, 15_000);

  it("is still awaited by close() when its client disconnected first", async () => {
    let tunnel: ChildProcess | undefined;
    const { client } = await connected(() => (tunnel = stubborn()));
    await delay(100);
    client.socket.destroy();
    await delay(100);
    await viewers[0]!.close();
    expect(tunnel!.signalCode).toBe("SIGKILL");
  }, 15_000);
});

describe("open and close cycles", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "omega-viewer-reap-"));
    writeFileSync(join(directory, "docker"), `#!/bin/sh\necho $$ >> ${join(directory, "pids")}\nexec cat\n`);
    chmodSync(join(directory, "docker"), 0o755);
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  const resources = () => process.getActiveResourcesInfo().filter((name) => ["TCPServerWrap", "TCPSocketWrap", "ProcessWrap"].includes(name)).length;

  it("leaves no tunnel, listener, handle or process hook behind after 20 cycles", async () => {
    const ok: CommandResult = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
    const stored: CommandResult = { ...ok, stdout: new TextEncoder().encode("/tmp/omega-vnc.Zz9\n") };
    const desktop = { docker: join(directory, "docker"), container: "c", exec: async (argv: readonly string[]) => (argv.includes("omega-vnc-passwd") ? stored : ok) };
    const hooks = () => ["exit", "SIGTERM", "SIGINT"].map((name) => process.listenerCount(name));
    await delay(50);
    const before = { resources: resources(), hooks: hooks() };
    for (let cycle = 0; cycle < 20; cycle += 1) {
      const endpoint = await openVncViewer(desktop);
      const port = Number(new URL(endpoint.url!).port);
      const { session } = readPage((await get(endpoint.url!)).body);
      const accepted = await webSocket(port, { origin: `http://127.0.0.1:${port}`, protocol: `omega.${session}` });
      expect(accepted.status).toBe(101);
      accepted.socket.write(clientFrame(0x82, Buffer.from("hello")));
      await delay(10);
      await endpoint.close();
      accepted.socket.destroy();
    }
    const pidsNow = () => (existsSync(join(directory, "pids")) ? readFileSync(join(directory, "pids"), "utf8").split("\n").filter((line) => line.length > 0) : []);
    // Handles close a moment after close() resolves, longer on a busy host: wait for the settled state, not for a fixed time.
    for (let attempt = 0; attempt < 100 && (resources() !== before.resources || pidsNow().some((pid) => existsSync(`/proc/${pid}`))); attempt += 1) await delay(50);
    const pids = existsSync(join(directory, "pids")) ? readFileSync(join(directory, "pids"), "utf8").split("\n").filter((line) => line.length > 0) : [];
    expect(pids).toHaveLength(20);
    for (const pid of pids) expect(existsSync(`/proc/${pid}`)).toBe(false);
    expect(hooks()).toEqual(before.hooks);
    expect(resources()).toBe(before.resources);
  }, 60_000);
});
