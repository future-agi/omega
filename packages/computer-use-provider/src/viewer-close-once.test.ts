import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { clientFrame, delay, get, parseFrames, readPage, webSocket } from "./viewer.test-support.js";

/** One close frame per connection: a tunnel that ends while a close is already in progress does not send a second one. */
const viewers: BrowserViewer[] = [];

afterEach(async () => {
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/** A tunnel whose stdout is a bare emitter, so a test decides exactly when the data arrives and when the end does. */
function scriptedTunnel(): { child: ChildProcess; stdout: EventEmitter } {
  const stdout = Object.assign(new EventEmitter(), { pause() { return this; }, resume() { return this; } });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout,
    pid: undefined,
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill() { return true; }
  });
  return { child: child as unknown as ChildProcess, stdout };
}

describe("close frames per connection", () => {
  it("sends exactly one when the tunnel reaches EOF while a close the client started is still being written", async () => {
    const tunnel = scriptedTunnel();
    const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => tunnel.child });
    viewers.push(viewer);
    const { session } = readPage((await get(viewer.url)).body);
    const accepted = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${session}` });
    expect(accepted.status).toBe(101);
    const socket = accepted.socket;
    // The client reads nothing for now, so 16 MiB of desktop bytes sit in the bridge's write queue and every later write waits behind them.
    socket.pause();
    for (let sent = 0; sent < 16; sent += 1) tunnel.stdout.emit("data", Buffer.alloc(1024 * 1024, 0x41));
    await delay(100);
    // The client starts a close; its echo is queued behind the backlog, so the connection is "closing" but not finished.
    socket.write(clientFrame(0x88, Buffer.from([0x03, 0xe8])));
    await delay(300);
    // The tunnel ends now.
    tunnel.stdout.emit("end");
    await delay(100);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.resume();
    await new Promise<void>((resolve) => { socket.once("close", () => resolve()); setTimeout(resolve, 5000).unref(); });
    const closes = parseFrames(Buffer.concat([accepted.rest, ...chunks])).filter((entry) => entry.opcode === 0x8);
    expect(closes).toHaveLength(1);
  }, 20_000);

  it("still sends one close frame, code 1000, when the tunnel ends on its own", async () => {
    const tunnel = scriptedTunnel();
    const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => tunnel.child });
    viewers.push(viewer);
    const { session } = readPage((await get(viewer.url)).body);
    const accepted = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${session}` });
    const chunks: Buffer[] = [accepted.rest];
    accepted.socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    tunnel.stdout.emit("end");
    await new Promise<void>((resolve) => { accepted.socket.once("close", () => resolve()); setTimeout(resolve, 5000).unref(); });
    const closes = parseFrames(Buffer.concat(chunks)).filter((entry) => entry.opcode === 0x8);
    expect(closes).toHaveLength(1);
    expect(closes[0]!.payload.readUInt16BE(0)).toBe(1000);
  }, 20_000);
});
