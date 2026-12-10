import { spawn } from "node:child_process";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { delay, get, readPage, webSocket } from "./viewer.test-support.js";

/**
 * The viewer's listener is bounded: a `POST /control` body has 2 seconds from the request to arrive, and the listener holds at most 16 sockets
 * at once (HTTP and WebSocket alike). A further one closes the oldest idle socket (no request in progress, not the page's WebSocket) and is
 * served; only when none of the 16 is idle is it closed before anything on it is read or served.
 */
const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/** The body deadline of a control report, and the socket cap of the listener. */
const BODY_DEADLINE_MS = 2_000;
const MAX_SOCKETS = 16;

async function open(calls: ViewerControl[] = []): Promise<BrowserViewer> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }), onControl: (who) => { calls.push(who); } });
  viewers.push(viewer);
  return viewer;
}

/** The page's control secret and its WebSocket, opened as a browser opens them. */
async function livePage(viewer: BrowserViewer): Promise<{ secret: string; socket: Socket }> {
  // On a connection of its own that ends with the answer, so only the WebSocket stays open.
  const body = (await get(viewer.url, { headers: { connection: "close" } })).body;
  const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
  if (secret === undefined) throw new Error("the page holds no control secret");
  const { status, socket } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
  sockets.push(socket);
  socket.on("error", () => undefined);
  expect(status).toBe(101);
  return { secret, socket };
}

/** A raw connection: what it received, when it closed (ms after it was opened), and the socket. */
interface Raw { readonly socket: Socket; received(): string; closedAt(): number | undefined; closed: Promise<void> }

function raw(port: number): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const socket = connect({ host: "127.0.0.1", port });
    sockets.push(socket);
    let text = "";
    let closedAt: number | undefined;
    const closed = new Promise<void>((done) => socket.once("close", () => { closedAt = Date.now() - started; done(); }));
    socket.on("data", (chunk: Buffer) => { text += chunk.toString("latin1"); });
    socket.on("error", () => undefined);
    socket.once("connect", () => resolve({ socket, received: () => text, closedAt: () => closedAt, closed }));
    socket.once("error", reject);
  });
}

/** The head of a chunked `POST /control` with the page's own Host, Origin and secret. */
function controlHead(port: number, secret: string): string {
  return [
    "POST /control HTTP/1.1", `Host: 127.0.0.1:${port}`, `Origin: http://127.0.0.1:${port}`, `x-omega-control: ${secret}`,
    "Transfer-Encoding: chunked", "", ""
  ].join("\r\n");
}

const within = (promise: Promise<unknown>, ms: number): Promise<boolean> => Promise.race([promise.then(() => true), delay(ms).then(() => false)]);

describe("a control report whose body is slow", () => {
  it("that stalls gets the plain not-found answer and its connection closed about 2 s after the request, and the host is told nothing", async () => {
    const calls: ViewerControl[] = [];
    const viewer = await open(calls);
    const { secret } = await livePage(viewer);
    const reference = await get(`http://127.0.0.1:${viewer.port}/nope`);
    const client = await raw(viewer.port);
    // The body is complete but its last chunk never comes.
    client.socket.write(`${controlHead(viewer.port, secret)}3\r\nyou\r\n`);
    expect(await within(client.closed, BODY_DEADLINE_MS + 1_500)).toBe(true);
    expect(client.closedAt()!).toBeGreaterThanOrEqual(BODY_DEADLINE_MS - 100);
    expect(client.received()).toMatch(/^HTTP\/1\.1 404 /u);
    expect(client.received()).toContain(`\r\n${reference.body}`);
    expect(client.received()).toContain(`content-type: ${String(reference.headers["content-type"])}`);
    expect(client.received()).toContain(`content-security-policy: ${String(reference.headers["content-security-policy"])}`);
    expect(calls).toEqual([]);
  });

  it("that trickles in past 2 s is refused all the same, though each byte arrives well inside the request timeout", async () => {
    const calls: ViewerControl[] = [];
    const viewer = await open(calls);
    const { secret } = await livePage(viewer);
    const client = await raw(viewer.port);
    client.socket.write(controlHead(viewer.port, secret));
    for (const part of ["1\r\ny\r\n", "1\r\no\r\n", "1\r\nu\r\n", "0\r\n\r\n"]) {
      await delay(800);
      if (client.closedAt() !== undefined) break;
      client.socket.write(part);
    }
    expect(await within(client.closed, 1_500)).toBe(true);
    expect(client.received()).toMatch(/^HTTP\/1\.1 404 /u);
    expect(calls).toEqual([]);
  });

  it("that arrives in time in chunks is taken as before", async () => {
    const calls: ViewerControl[] = [];
    const viewer = await open(calls);
    const { secret } = await livePage(viewer);
    const client = await raw(viewer.port);
    client.socket.write(controlHead(viewer.port, secret));
    for (const part of ["1\r\ny\r\n", "2\r\nou\r\n", "0\r\n\r\n"]) { await delay(100); client.socket.write(part); }
    for (let waited = 0; waited < 2_000 && !client.received().includes("\r\n\r\n"); waited += 20) await delay(20);
    expect(client.received()).toMatch(/^HTTP\/1\.1 204 /u);
    expect(calls).toEqual(["you"]);
  });
});

/** A `GET` of the stylesheet on a kept-alive connection: the smallest request every state answers. */
const cssRequest = (port: number): string => `GET /viewer.css HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`;

/** Waits up to `ms` for the head of an answer on `client`. */
async function answered(client: Raw, ms = 2_000): Promise<string> {
  for (let waited = 0; waited < ms && !client.received().includes("\r\n\r\n"); waited += 20) await delay(20);
  return client.received();
}

/**
 * `count` keep-alive clients that each send a request every 200 ms, as a local process holding the listener's sockets would: each is idle
 * between its requests. They stop when the socket closes or `stop()` is called.
 */
async function keptAlive(port: number, count: number): Promise<{ clients: Raw[]; stop(): void }> {
  const clients: Raw[] = [];
  for (let index = 0; index < count; index += 1) clients.push(await raw(port));
  const timers = clients.map((client) => {
    client.socket.write(cssRequest(port));
    return setInterval(() => { if (client.closedAt() === undefined) client.socket.write(cssRequest(port)); }, 200);
  });
  await delay(100);
  return { clients, stop: () => { for (const timer of timers) clearInterval(timer); } };
}

/** `count` clients each in the middle of a `POST /control` whose body has not come: a request in progress for up to 2 s. */
async function midRequest(port: number, count: number): Promise<Raw[]> {
  const clients: Raw[] = [];
  for (let index = 0; index < count; index += 1) {
    const client = await raw(port);
    client.socket.write(controlHead(port, "not-the-secret"));
    clients.push(client);
  }
  await delay(100);
  return clients;
}

describe("the viewer's listener", () => {
  // Changed on purpose (review finding: a local process could hold all 16 sockets idle and lock the page out): a socket past the cap now
  // evicts the oldest idle one, and is closed unserved only when all 16 are busy. This test held 16 idle sockets and expected a 17th refused;
  // it now holds 16 requests in progress, which nothing may evict.
  it("closes a 17th socket before serving it while all 16 are in the middle of a request, and serves a new one once one of the 16 closed", async () => {
    const viewer = await open();
    const held = await midRequest(viewer.port, MAX_SOCKETS);
    expect(held.every((client) => client.closedAt() === undefined)).toBe(true);
    const extra = await raw(viewer.port);
    extra.socket.write(cssRequest(viewer.port));
    expect(await within(extra.closed, 1_000)).toBe(true);
    expect(extra.received()).toBe("");
    expect(held.every((client) => client.closedAt() === undefined && client.received() === "")).toBe(true);
    held[0]!.socket.destroy();
    await delay(100);
    const later = await raw(viewer.port);
    later.socket.write(cssRequest(viewer.port));
    expect(await answered(later)).toMatch(/^HTTP\/1\.1 200 /u);
    expect(held.slice(1).every((client) => client.closedAt() === undefined)).toBe(true);
  });

  it("counts the page's WebSocket among the 16 and never evicts it: with 15 requests in progress a 17th socket is closed unserved", async () => {
    const viewer = await open();
    const { socket } = await livePage(viewer);
    await delay(50);
    const held = await midRequest(viewer.port, MAX_SOCKETS - 1);
    expect(held.every((client) => client.closedAt() === undefined)).toBe(true);
    const extra = await raw(viewer.port);
    extra.socket.write(cssRequest(viewer.port));
    expect(await within(extra.closed, 1_000)).toBe(true);
    expect(extra.received()).toBe("");
    expect(socket.destroyed).toBe(false);
  });

  it("serves a 17th socket while 16 kept-alive clients keep sending requests, and closes the oldest of them for it", async () => {
    const viewer = await open();
    const spam = await keptAlive(viewer.port, MAX_SOCKETS);
    try {
      expect(spam.clients.every((client) => client.closedAt() === undefined)).toBe(true);
      // The page itself, on a socket of its own: the one-time address still opens it.
      const page = await raw(viewer.port);
      page.socket.write(`GET ${new URL(viewer.url).pathname} HTTP/1.1\r\nHost: 127.0.0.1:${viewer.port}\r\n\r\n`);
      expect(await answered(page)).toMatch(/^HTTP\/1\.1 200 /u);
      await delay(100);
      expect(page.received()).toContain('<meta name="omega-control"');
      expect(spam.clients[0]!.closedAt()).not.toBeUndefined();
      expect(spam.clients.slice(1).every((client) => client.closedAt() === undefined)).toBe(true);
      // And again: the next oldest goes, never the newest.
      const next = await raw(viewer.port);
      next.socket.write(cssRequest(viewer.port));
      expect(await answered(next)).toMatch(/^HTTP\/1\.1 200 /u);
      expect(spam.clients[1]!.closedAt()).not.toBeUndefined();
      expect(page.closedAt()).toBeUndefined();
    } finally { spam.stop(); }
  });

  it("answers the open page's control report while its WebSocket and 15 kept-alive clients fill the listener, so Hand back reaches the bridge", async () => {
    const calls: ViewerControl[] = [];
    const viewer = await open(calls);
    const { secret, socket } = await livePage(viewer);
    const spam = await keptAlive(viewer.port, MAX_SOCKETS - 1);
    try {
      for (const who of ["you", "agent"]) {
        const client = await raw(viewer.port);
        client.socket.write(`${controlHead(viewer.port, secret)}${who.length.toString(16)}\r\n${who}\r\n0\r\n\r\n`);
        expect(await answered(client)).toMatch(/^HTTP\/1\.1 204 /u);
      }
      expect(calls).toEqual(["you", "agent"]);
      expect(socket.destroyed).toBe(false);
    } finally { spam.stop(); }
  });

  it("closes the oldest idle socket for a 17th, passing over older ones in the middle of a request", async () => {
    const viewer = await open();
    const busy = await midRequest(viewer.port, MAX_SOCKETS - 1);
    // Idle: connected, nothing sent yet.
    const idle = await raw(viewer.port);
    await delay(50);
    const extra = await raw(viewer.port);
    extra.socket.write(cssRequest(viewer.port));
    expect(await answered(extra)).toMatch(/^HTTP\/1\.1 200 /u);
    expect(idle.closedAt()).not.toBeUndefined();
    expect(busy.every((client) => client.closedAt() === undefined)).toBe(true);
  });
});
