import { createHash } from "node:crypto";
import { request } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { chromiumPipeArgv, startCdpPipeBridge, type ComputerPipe, type OpenComputerPipe } from "./cdp-pipe-bridge.js";

const launch = { chromiumPath: "/usr/bin/chromium", userDataDir: "/tmp/browser profile" };
const key = "dGhlIHNhbXBsZSBub25jZQ==";
const bridges: Awaited<ReturnType<typeof startCdpPipeBridge>>[] = [];
const rawSockets: Duplex[] = [];

class FakePipe implements ComputerPipe {
  writes: string[] = [];
  closeCalls = 0;
  onWrite?: (message: string) => void;
  private data?: (chunk: Uint8Array) => void;
  private exit?: (code: number | null) => void;
  write(chunk: Uint8Array | string): void {
    const message = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    this.writes.push(message);
    this.onWrite?.(message);
  }
  onData(listener: (chunk: Uint8Array) => void): void { this.data = listener; }
  onExit(listener: (code: number | null) => void): void { this.exit = listener; }
  close(): void { this.closeCalls++; this.exit?.(0); }
  emit(chunk: string | Uint8Array): void { this.data?.(typeof chunk === "string" ? Buffer.from(chunk) : chunk); }
  end(code: number | null = 0): void { this.exit?.(code); }
}

async function setup(options: { signal?: AbortSignal; env?: Record<string, string> } = {}) {
  const pipe = new FakePipe();
  const calls: Parameters<OpenComputerPipe>[0][] = [];
  const bridge = await startCdpPipeBridge({ ...launch, ...options, openPipe: async (args) => { calls.push(args); return pipe; } });
  bridges.push(bridge);
  return { pipe, bridge, calls };
}

async function connect(endpoint: string): Promise<WebSocket> {
  const socket = new WebSocket(endpoint);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
  });
  return socket;
}

function messages(socket: WebSocket, count = 1): Promise<string[]> {
  return new Promise((resolve) => {
    const values: string[] = [];
    const listener = (event: MessageEvent) => {
      values.push(String(event.data));
      if (values.length === count) { socket.removeEventListener("message", listener); resolve(values); }
    };
    socket.addEventListener("message", listener);
  });
}

function closed(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => socket.addEventListener("close", () => resolve(), { once: true }));
}

function upgrade(endpoint: string, headers: Record<string, string> = {}): Promise<{ status: number; socket?: Duplex; head: Buffer; accept?: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = request(endpoint.replace(/^ws:/u, "http:"), {
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": key, ...headers },
    });
    req.once("error", reject);
    req.once("response", (response) => {
      response.resume();
      resolve({ status: response.statusCode!, head: Buffer.alloc(0) });
    });
    req.once("upgrade", (response, socket, head) => {
      rawSockets.push(socket);
      resolve({ status: response.statusCode!, socket, head, accept: response.headers["sec-websocket-accept"] as string | undefined });
    });
    req.end();
  });
}

function masked(text: string | Buffer, opcode = 1, fin = true): Buffer {
  const payload = typeof text === "string" ? Buffer.from(text) : text;
  const extended = payload.length < 126 ? 0 : payload.length <= 0xffff ? 2 : 8;
  const frame = Buffer.alloc(2 + extended + 4 + payload.length);
  frame[0] = (fin ? 0x80 : 0) | opcode;
  frame[1] = 0x80 | (extended === 0 ? payload.length : extended === 2 ? 126 : 127);
  if (extended === 2) frame.writeUInt16BE(payload.length, 2);
  if (extended === 8) frame.writeBigUInt64BE(BigInt(payload.length), 2);
  const mask = Buffer.from([17, 34, 51, 68]);
  mask.copy(frame, 2 + extended);
  for (let i = 0; i < payload.length; i++) frame[6 + extended + i] = payload[i]! ^ mask[i % 4]!;
  return frame;
}

function frames(socket: Duplex, count: number, head: Buffer = Buffer.alloc(0)): Promise<{ opcode: number; payload: Buffer; lengthTag: number }[]> {
  return new Promise((resolve) => {
    let pending: Buffer = head;
    const result: { opcode: number; payload: Buffer; lengthTag: number }[] = [];
    const consume = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        const lengthTag = pending[1]! & 127;
        const offset = lengthTag === 126 ? 4 : lengthTag === 127 ? 10 : 2;
        if (pending.length < offset) return;
        const length = lengthTag === 126 ? pending.readUInt16BE(2) : lengthTag === 127 ? Number(pending.readBigUInt64BE(2)) : lengthTag;
        if (pending.length < offset + length) return;
        expect(pending[1]! & 128).toBe(0);
        result.push({ opcode: pending[0]! & 15, payload: pending.subarray(offset, offset + length), lengthTag });
        pending = pending.subarray(offset + length);
        if (result.length === count) { socket.off("data", consume); resolve(result); return; }
      }
    };
    socket.on("data", consume);
    consume(Buffer.alloc(0));
  });
}

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
  rawSockets.splice(0).forEach((socket) => socket.destroy());
});

describe("chromiumPipeArgv", () => {
  it("uses a constant fd-remapping script and passes shell metacharacters as literal arguments", () => {
    const chromiumPath = "/opt/chrome $(not-a-command)/chromium";
    const userDataDir = "/tmp/profile;still-one-argument";
    expect(chromiumPipeArgv({ chromiumPath, userDataDir, proxyServer: "http://127.0.0.1:8080", extraArgs: ["--headless=new"] })).toEqual([
      "sh", "-c", 'exec "$0" "$@" 3<&0 4>&1 1>&2', chromiumPath,
      "--remote-debugging-pipe", `--user-data-dir=${userDataDir}`, "--no-first-run", "--no-default-browser-check", "--no-sandbox",
      "--proxy-server=http://127.0.0.1:8080", "--headless=new",
    ]);
    expect(chromiumPipeArgv(launch)).not.toContain("--proxy-server=undefined");
    expect(chromiumPipeArgv(launch).some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
  });
  it.each(["http://user:password@localhost:8080", "user@localhost:8080", "http://localhost:8080 ", "http://local\thost:8080"])("refuses credentialed or whitespace proxy %s", (proxyServer) => {
    expect(() => chromiumPipeArgv({ ...launch, proxyServer })).toThrow(/proxy/iu);
  });
  it.each([{ chromiumPath: "chromium" }, { userDataDir: "./profile" }])("refuses relative paths %o", (paths) => {
    expect(() => chromiumPipeArgv({ ...launch, ...paths })).toThrow(/absolute/iu);
  });
});

describe("startCdpPipeBridge", () => {
  it("forwards argv, env and signal and handshakes only at an opaque loopback endpoint", async () => {
    const controller = new AbortController();
    const env = { DISPLAY: ":1" };
    const { bridge, calls } = await setup({ signal: controller.signal, env });
    expect(bridge.wsEndpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9]{32}$/u);
    expect(calls).toEqual([{ argv: chromiumPipeArgv(launch), env, signal: controller.signal }]);
    const response = await upgrade(bridge.wsEndpoint);
    expect(response.status).toBe(101);
    expect(response.accept).toBe(createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64"));
  });
  it("returns 404 for a wrong path or query and does not consume the sole client slot", async () => {
    const { bridge } = await setup();
    expect((await upgrade(bridge.wsEndpoint + "/wrong")).status).toBe(404);
    expect((await upgrade(bridge.wsEndpoint + "?wrong=1")).status).toBe(404);
    const socket = await connect(bridge.wsEndpoint);
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });
  it("refuses a second client without disrupting the first", async () => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    expect((await upgrade(bridge.wsEndpoint)).status).toBe(403);
    const received = messages(socket);
    pipe.emit('{"id":1}\0');
    expect(await received).toEqual(['{"id":1}']);
  });
  it("refuses an invalid WebSocket handshake without consuming the client slot", async () => {
    const { bridge } = await setup();
    expect((await upgrade(bridge.wsEndpoint, { "Sec-WebSocket-Key": "invalid" })).status).toBe(403);
    expect((await upgrade(bridge.wsEndpoint, { "Sec-WebSocket-Version": "12" })).status).toBe(403);
    await connect(bridge.wsEndpoint);
  });
  it("writes a client text message with a trailing NUL", async () => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    const written = new Promise<string>((resolve) => { pipe.onWrite = resolve; });
    socket.send('{"id":1,"method":"Browser.getVersion"}');
    expect(await written).toBe('{"id":1,"method":"Browser.getVersion"}\0');
  });
  it("buffers split pipe output, including split UTF-8, and separates coalesced messages", async () => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    const received = messages(socket, 3);
    const first = Buffer.from('{"value":"日本"}\0');
    pipe.emit(first.subarray(0, 11));
    pipe.emit(first.subarray(11, first.length - 1));
    pipe.emit('\0{"id":2}\0{"id":');
    pipe.emit('3}\0');
    expect(await received).toEqual(['{"value":"日本"}', '{"id":2}', '{"id":3}']);
  });
  it.each([1024, 70 * 1024])("round-trips a %i byte message through Node's WebSocket client", async (size) => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    pipe.onWrite = (message) => pipe.emit(message);
    const text = "x".repeat(size);
    const received = messages(socket);
    socket.send(text);
    expect(await received).toEqual([text]);
    expect(pipe.writes).toEqual([text + "\0"]);
  });
  it.each([125, 126, 65535, 65536])("writes an unmasked frame with the correct length encoding for %i bytes", async (size) => {
    const { bridge, pipe } = await setup();
    const { socket, head } = await upgrade(bridge.wsEndpoint);
    const received = frames(socket!, 1, head);
    pipe.emit("x".repeat(size) + "\0");
    const [frame] = await received;
    expect(frame).toEqual({ opcode: 1, payload: Buffer.from("x".repeat(size)), lengthTag: size < 126 ? size : size <= 65535 ? 126 : 127 });
  });
  it("handles split frames, text continuations, and interleaved ping/pong", async () => {
    const { bridge, pipe } = await setup();
    const { socket, head } = await upgrade(bridge.wsEndpoint);
    pipe.onWrite = (message) => pipe.emit(message);
    const received = frames(socket!, 2, head);
    const first = masked('{"id":', 1, false);
    socket!.write(first.subarray(0, 3));
    socket!.write(Buffer.concat([first.subarray(3), masked("ping", 9), masked("1}", 0)]));
    expect(await received).toEqual([
      { opcode: 10, payload: Buffer.from("ping"), lengthTag: 4 },
      { opcode: 1, payload: Buffer.from('{"id":1}'), lengthTag: 8 },
    ]);
    expect(pipe.writes).toEqual(['{"id":1}\0']);
  });
  it("rejects an oversized message from its header without waiting for its payload", async () => {
    const { bridge, pipe } = await setup();
    const { socket, head } = await upgrade(bridge.wsEndpoint);
    const received = frames(socket!, 1, head);
    const header = Buffer.alloc(14);
    header[0] = 0x81; header[1] = 0xff;
    header.writeBigUInt64BE(BigInt(64 * 1024 * 1024 + 1), 2);
    socket!.write(header);
    expect((await received)[0]!.opcode).toBe(8);
    await bridge.close();
    expect(pipe.writes).toEqual([]);
    expect(pipe.closeCalls).toBe(1);
  });
  it.each([
    Buffer.from([0x81, 1, 65]), masked("binary", 2), masked("orphan", 0), masked("ping", 9, false),
    masked(Buffer.from([0xff])), masked(Buffer.from([0]), 8),
  ])("closes malformed or unsupported client frames without relaying them", async (frame) => {
    const { bridge, pipe } = await setup();
    const { socket, head } = await upgrade(bridge.wsEndpoint);
    const received = frames(socket!, 1, head);
    socket!.write(frame);
    expect((await received)[0]!.opcode).toBe(8);
    await bridge.close();
    expect(pipe.writes).toEqual([]);
  });
  it("closes the WebSocket when the computer pipe exits", async () => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    const ended = closed(socket);
    pipe.end(1);
    await ended;
    await bridge.close();
    expect(pipe.closeCalls).toBe(1);
  });
  it("closes the pipe on WebSocket close and makes repeated close calls idempotent", async () => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    const ended = closed(socket);
    socket.close();
    await ended;
    await Promise.all([bridge.close(), bridge.close(), bridge.close()]);
    expect(pipe.closeCalls).toBe(1);
  });
  it("can close before a client connects", async () => {
    const { bridge, pipe } = await setup();
    await Promise.all([bridge.close(), bridge.close()]);
    expect(pipe.closeCalls).toBe(1);
  });
  it("preserves complete pipe messages emitted before the client attaches", async () => {
    const { bridge, pipe } = await setup();
    pipe.emit('{"id":1}\0{"id":');
    const socket = new WebSocket(bridge.wsEndpoint);
    const received = messages(socket, 2);
    await new Promise<void>((resolve) => socket.addEventListener("open", () => resolve(), { once: true }));
    pipe.emit('2}\0');
    expect(await received).toEqual(['{"id":1}', '{"id":2}']);
  });
  it("closes an attached socket when explicitly closed", async () => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    const ended = closed(socket);
    await bridge.close();
    await ended;
    expect(pipe.closeCalls).toBe(1);
  });
  it("closes the pipe if a raw WebSocket transport disconnects", async () => {
    const { bridge, pipe } = await setup();
    const { socket } = await upgrade(bridge.wsEndpoint);
    const pipeClosed = new Promise<void>((resolve) => {
      const original = pipe.close.bind(pipe);
      pipe.close = () => { original(); resolve(); };
    });
    socket!.destroy();
    await pipeClosed;
    await bridge.close();
    expect(pipe.closeCalls).toBe(1);
  });
  it("cleans up when a pipe write fails", async () => {
    const { bridge, pipe } = await setup();
    const socket = await connect(bridge.wsEndpoint);
    pipe.onWrite = () => { throw new Error("closed transport"); };
    const ended = closed(socket);
    socket.send('{"id":1}');
    await ended;
    await bridge.close();
    expect(pipe.closeCalls).toBe(1);
  });
  it("cleans up a pipe that finishes opening after an abort", async () => {
    const controller = new AbortController();
    const pipe = new FakePipe();
    let finish!: (pipe: ComputerPipe) => void;
    const starting = startCdpPipeBridge({ ...launch, signal: controller.signal, openPipe: () => new Promise((resolve) => { finish = resolve; }) });
    controller.abort();
    finish(pipe);
    await expect(starting).rejects.toThrow();
    expect(pipe.closeCalls).toBe(1);
  });
  it("cleans up a pipe that reports exit while its listener is installed", async () => {
    const pipe = new FakePipe();
    pipe.onExit = (listener) => { listener(1); };
    await expect(startCdpPipeBridge({ ...launch, openPipe: async () => pipe })).rejects.toThrow(/exited/iu);
    expect(pipe.closeCalls).toBe(1);
  });
  it("aborts both sides after startup and refuses an already-aborted launch", async () => {
    const controller = new AbortController();
    const { bridge, pipe } = await setup({ signal: controller.signal });
    const socket = await connect(bridge.wsEndpoint);
    const ended = closed(socket);
    controller.abort();
    await ended;
    await bridge.close();
    expect(pipe.closeCalls).toBe(1);
    let opened = false;
    await expect(startCdpPipeBridge({ ...launch, signal: controller.signal, openPipe: async () => { opened = true; return pipe; } })).rejects.toThrow();
    expect(opened).toBe(false);
  });
});
