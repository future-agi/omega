import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";

/** Helpers shared by the viewer tests: a plain HTTP client, a minimal WebSocket client and the frames it sends. */
export interface Reply { readonly status: number; readonly headers: Record<string, string | string[] | undefined>; readonly body: string }

export function get(url: string, extra: { readonly headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = request(url, { method: "GET", headers: extra.headers }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

/** The page's own credentials: what a browser reads from the first answer. */
export function readPage(body: string): { password: string; session: string } {
  const password = /name="omega-password" content="([^"]+)"/u.exec(body)?.[1];
  const session = /name="omega-session" content="([^"]+)"/u.exec(body)?.[1];
  if (password === undefined || session === undefined) throw new Error("the page holds no credentials");
  return { password, session };
}

/** A minimal WebSocket client: the handshake, one masked binary frame out, one frame back. */
export function webSocket(port: number, options: { readonly origin?: string; readonly protocol?: string; readonly path?: string; readonly sendWithHandshake?: Buffer }): Promise<{ readonly status: number; readonly socket: ReturnType<typeof connect>; readonly rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const lines = [
      `GET ${options.path ?? "/ws"} HTTP/1.1`, `Host: 127.0.0.1:${port}`, "Upgrade: websocket", "Connection: Upgrade",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`, "Sec-WebSocket-Version: 13",
      ...(options.origin === undefined ? [] : [`Origin: ${options.origin}`]),
      ...(options.protocol === undefined ? [] : [`Sec-WebSocket-Protocol: ${options.protocol}`])
    ];
    socket.write(Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`), options.sendWithHandshake ?? Buffer.alloc(0)]));
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf("\r\n\r\n");
      if (end < 0) return;
      socket.removeAllListeners("data");
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/u.exec(received.toString("latin1"))?.[1]), socket, rest: received.subarray(end + 4) });
    });
    socket.on("error", reject);
  });
}

export function maskedBinary(payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const body = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!));
  return Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, body]);
}

export function nextData(socket: ReturnType<typeof connect>, already: Buffer): Promise<Buffer> {
  return new Promise((resolve) => {
    if (already.length > 0) return resolve(already);
    socket.once("data", (chunk: Buffer) => resolve(chunk));
  });
}

export function portIsOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect({ host: "127.0.0.1", port });
    probe.once("connect", () => { probe.destroy(); resolve(true); });
    probe.once("error", () => resolve(false));
  });
}


export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A frame from the server (unmasked), as the client parses it. */
export interface ServerFrame { readonly opcode: number; readonly fin: boolean; readonly payload: Buffer }

/** Every complete server frame at the start of `bytes`; a partial tail is ignored. */
export function parseFrames(bytes: Buffer): ServerFrame[] {
  const frames: ServerFrame[] = [];
  let offset = 0;
  while (bytes.length - offset >= 2) {
    const first = bytes[offset]!;
    let length = bytes[offset + 1]! & 0x7f;
    let start = offset + 2;
    if (length === 126) { if (bytes.length - offset < 4) break; length = bytes.readUInt16BE(offset + 2); start = offset + 4; }
    else if (length === 127) { if (bytes.length - offset < 10) break; length = Number(bytes.readBigUInt64BE(offset + 2)); start = offset + 10; }
    if (bytes.length < start + length) break;
    frames.push({ opcode: first & 0x0f, fin: (first & 0x80) !== 0, payload: bytes.subarray(start, start + length) });
    offset = start + length;
  }
  return frames;
}

/** A frame as a client sends it: `first` is the whole first byte (FIN, RSV and opcode); the payload is masked unless `masked` is false. */
export function clientFrame(first: number, payload: Buffer, options: { readonly masked?: boolean } = {}): Buffer {
  const masked = options.masked ?? true;
  const flag = masked ? 0x80 : 0;
  const length = payload.length;
  const header = length < 126 ? Buffer.from([first, flag | length]) : length < 65536 ? Buffer.from([first, flag | 126, length >> 8, length & 0xff]) : Buffer.concat([Buffer.from([first, flag | 127]), (() => { const big = Buffer.alloc(8); big.writeBigUInt64BE(BigInt(length)); return big; })()]);
  if (!masked) return Buffer.concat([header, payload]);
  const mask = randomBytes(4);
  return Buffer.concat([header, mask, Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!))]);
}

/** What arrives on a WebSocket after the handshake, and when it ends. */
export interface Watched {
  readonly socket: ReturnType<typeof connect>;
  /** Every server frame received so far. */
  frames(): ServerFrame[];
  /** The code of the first close frame received, if any. */
  closeCode(): number | undefined;
  /** Resolves true once the socket closed, false after `ms` without it. */
  closedWithin(ms: number): Promise<boolean>;
}

export function watch(socket: ReturnType<typeof connect>, rest: Buffer, onFrame?: (frame: ServerFrame) => void): Watched {
  let received = Buffer.from(rest);
  let seen = 0;
  let closed = false;
  const closedPromise = new Promise<void>((resolve) => socket.once("close", () => { closed = true; resolve(); }));
  const scan = () => {
    const all = parseFrames(received);
    for (; seen < all.length; seen += 1) onFrame?.(all[seen]!);
  };
  scan();
  socket.on("data", (chunk: Buffer) => { received = Buffer.concat([received, chunk]); scan(); });
  socket.on("error", () => undefined);
  return {
    socket,
    frames: () => parseFrames(received),
    closeCode: () => {
      const close = parseFrames(received).find((entry) => entry.opcode === 0x8);
      return close === undefined || close.payload.length < 2 ? undefined : close.payload.readUInt16BE(0);
    },
    closedWithin: async (ms) => closed || (await Promise.race([closedPromise.then(() => true), delay(ms).then(() => false)]))
  };
}

/** Viewers opened by {@link pages}; a test file closes them in `afterEach` with {@link closePages}. */
const opened: BrowserViewer[] = [];

export async function closePages(): Promise<void> {
  for (const viewer of opened.splice(0)) await viewer.close();
}

/** What a viewer serves: the page (first use), the used-link page (second use), the style and the script. */
export async function pages(): Promise<{ used: string; page: string; css: string; script: string; viewer: BrowserViewer }> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  opened.push(viewer);
  const base = `http://127.0.0.1:${viewer.port}`;
  const page = (await get(viewer.url)).body;
  const used = (await get(viewer.url)).body;
  return { used, page, css: (await get(`${base}/viewer.css`)).body, script: (await get(`${base}/app.js`)).body, viewer };
}

/** The declarations of the rule whose selector list is exactly `selector`. */
export function rule(css: string, selector: string): string {
  const start = css.indexOf(`${selector}{`);
  if (start < 0) return "";
  return css.slice(start + selector.length + 1, css.indexOf("}", start));
}

/** Every rule whose selector list contains `selector`, as `{selectors, body}`. */
export function rulesFor(css: string, selector: string): Array<{ selectors: string[]; body: string }> {
  return [...css.matchAll(/([^{}]+)\{([^}]*)\}/gu)]
    .map((match) => ({ selectors: match[1]!.split(",").map((entry) => entry.trim()), body: match[2]! }))
    .filter((entry) => entry.selectors.includes(selector));
}

export const declared = (body: string, property: string): string | undefined => new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`, "u").exec(body)?.[1]?.trim();

