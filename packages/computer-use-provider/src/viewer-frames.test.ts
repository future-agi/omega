import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer, type ViewerBridgeOptions } from "./viewer-bridge.js";
import { clientFrame, delay, get, readPage, watch, webSocket, type Watched } from "./viewer.test-support.js";

/** The WebSocket frame parser of the browser viewer's bridge: what it refuses with a typed close, and what it still relays. */
const viewers: BrowserViewer[] = [];

afterEach(async () => {
  for (const viewer of viewers.splice(0)) await viewer.close();
});

const catTunnel = (): ChildProcess => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] });

async function connected(spawnTunnel: () => ChildProcess = catTunnel, extra: Partial<ViewerBridgeOptions> = {}): Promise<{ viewer: BrowserViewer; client: Watched }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel, ...extra });
  viewers.push(viewer);
  const { session } = readPage((await get(viewer.url)).body);
  const accepted = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${session}` });
  expect(accepted.status).toBe(101);
  return { viewer, client: watch(accepted.socket, accepted.rest) };
}

const text = (value: string) => Buffer.from(value, "latin1");

describe("a frame the bridge refuses", () => {
  const bad: Array<[string, () => Buffer]> = [
    ["a reserved bit set (RSV1)", () => clientFrame(0xc2, text("x"))],
    ["opcode 0x3", () => clientFrame(0x83, text("x"))],
    ["opcode 0xB", () => clientFrame(0x8b, text("x"))],
    ["a text frame", () => clientFrame(0x81, text("x"))],
    ["an unmasked frame", () => clientFrame(0x82, text("x"), { masked: false })],
    ["a ping with FIN clear", () => clientFrame(0x09, text("x"))],
    ["a ping of 126 bytes", () => clientFrame(0x89, Buffer.alloc(126))],
    ["a continuation with nothing open", () => clientFrame(0x80, text("x"))]
  ];
  for (const [name, build] of bad) {
    it(`closes with 1002 for ${name}`, async () => {
      const { client } = await connected();
      client.socket.write(build());
      expect(await client.closedWithin(1000)).toBe(true);
      expect(client.closeCode()).toBe(1002);
    });
  }

  it("closes with 1002 for a new binary message while a fragmented one is open", async () => {
    const { client } = await connected();
    client.socket.write(Buffer.concat([clientFrame(0x02, text("a")), clientFrame(0x82, text("b"))]));
    expect(await client.closedWithin(1000)).toBe(true);
    expect(client.closeCode()).toBe(1002);
  });

  it("closes with 1009 as soon as a header claims more than 1 MiB, before any payload is sent", async () => {
    const { client } = await connected();
    const header = Buffer.alloc(14);
    header[0] = 0x82;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(1024 * 1024 + 1), 2);
    client.socket.write(header);
    expect(await client.closedWithin(1000)).toBe(true);
    expect(client.closeCode()).toBe(1009);
  });
});

describe("a frame the bridge still relays", () => {
  it("relays a fragmented binary message in order and keeps the connection open", async () => {
    const { client } = await connected();
    client.socket.write(Buffer.concat([clientFrame(0x02, text("ab")), clientFrame(0x80, text("cd"))]));
    for (let attempt = 0; attempt < 40 && Buffer.concat(client.frames().map((entry) => entry.payload)).length < 4; attempt += 1) await delay(25);
    expect(Buffer.concat(client.frames().filter((entry) => entry.opcode === 0x2).map((entry) => entry.payload)).toString("latin1")).toBe("abcd");
    expect(await client.closedWithin(100)).toBe(false);
  });

  it("accepts a frame of exactly 1 MiB", async () => {
    const { client } = await connected();
    client.socket.write(clientFrame(0x82, Buffer.alloc(1024 * 1024, 0x41)));
    for (let attempt = 0; attempt < 80 && client.frames().reduce((sum, entry) => sum + entry.payload.length, 0) < 1024 * 1024; attempt += 1) await delay(25);
    expect(client.frames().reduce((sum, entry) => sum + entry.payload.length, 0)).toBe(1024 * 1024);
    expect(client.closeCode()).toBeUndefined();
  });
});

/** A tunnel whose stdin holds every write until the test releases it, as a stalled `docker exec` does. */
function stalledTunnel(): { child: ChildProcess; stdin: Writable; written: Buffer[]; release: () => void } {
  const written: Buffer[] = [];
  let held: Array<() => void> = [];
  const stdin = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, callback) { written.push(Buffer.from(chunk)); held.push(() => callback()); }
  });
  stdin.setMaxListeners(100);
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill(signal: NodeJS.Signals) {
      child.signalCode = signal;
      setImmediate(() => { child.emit("exit", null, signal); child.emit("close", null, signal); });
      return true;
    }
  });
  return { child: child as unknown as ChildProcess, stdin, written, release: () => { const calls = held; held = []; for (const call of calls) call(); } };
}

describe("backpressure from the tunnel", () => {
  it("keeps one drain listener however many frames arrive in one chunk, then relays them all in order", async () => {
    const tunnel = stalledTunnel();
    const { client } = await connected(() => tunnel.child);
    const payloads = Array.from({ length: 20 }, (_unused, index) => text(`frame-${String(index).padStart(2, "0")}`));
    client.socket.write(Buffer.concat(payloads.map((payload) => clientFrame(0x82, payload))));
    await delay(150);
    expect(tunnel.stdin.listenerCount("drain")).toBeLessThanOrEqual(1);
    for (let attempt = 0; attempt < 100 && tunnel.written.length < 20; attempt += 1) {
      tunnel.release();
      await delay(10);
    }
    tunnel.release();
    await delay(50);
    expect(tunnel.written.map((entry) => entry.toString("latin1"))).toEqual(payloads.map((entry) => entry.toString("latin1")));
    expect(tunnel.stdin.listenerCount("drain")).toBe(0);
    expect(client.closeCode()).toBeUndefined();
  });

  it("queues at most the buffering bound of client bytes for a stalled tunnel", async () => {
    const tunnel = stalledTunnel();
    const { client } = await connected(() => tunnel.child);
    const small = clientFrame(0x82, Buffer.alloc(1000, 0x42));
    // 3 MiB of small frames against a tunnel that takes nothing: more than the 2 MiB bound.
    for (let sent = 0; sent < 3 * 1024 * 1024; sent += small.length * 100) {
      client.socket.write(Buffer.concat(Array.from({ length: 100 }, () => small)));
      await delay(5);
    }
    await delay(200);
    expect(tunnel.stdin.writableLength).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(client.closeCode()).toBeUndefined();
  });

  it("processes a close frame that was waiting behind a stalled write as soon as the tunnel drains", async () => {
    const tunnel = stalledTunnel();
    const { client } = await connected(() => tunnel.child);
    client.socket.write(Buffer.concat([clientFrame(0x82, text("one")), clientFrame(0x82, text("two")), clientFrame(0x88, Buffer.from([0x03, 0xe8]))]));
    await delay(100);
    for (let attempt = 0; attempt < 50 && !(await client.closedWithin(0)); attempt += 1) {
      tunnel.release();
      await delay(10);
    }
    expect(await client.closedWithin(500)).toBe(true);
    expect(client.closeCode()).toBe(1000);
  });
});
