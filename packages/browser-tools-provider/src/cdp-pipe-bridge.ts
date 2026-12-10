import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { posix } from "node:path";
import type { Duplex } from "node:stream";

/** A long-lived sandbox exec transport: CDP input/output only, with stderr kept separate. */
export type ComputerPipe = {
  write(chunk: Uint8Array | string): void;
  onData(listener: (chunk: Uint8Array) => void): void;
  onExit(listener: (code: number | null) => void): void;
  close(): Promise<void> | void;
};
/** Open the sandbox process without exposing a network listener inside the computer. */
export type OpenComputerPipe = (options: { argv: readonly string[]; env?: Record<string, string>; signal?: AbortSignal }) => Promise<ComputerPipe>;
type Launch = { chromiumPath: string; userDataDir: string; proxyServer?: string };
const MAX_MESSAGE = 64 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Map stdin/stdout to Chromium's CDP fds 3/4; all caller values remain literal argv entries. */
export function chromiumPipeArgv({ chromiumPath, userDataDir, proxyServer, extraArgs = [] }: Launch & { extraArgs?: readonly string[] }): readonly string[] {
  if (![chromiumPath, userDataDir].every((path) => posix.isAbsolute(path) && !path.includes("\0"))) throw new Error("Chromium and user data paths must be absolute, NUL-free paths");
  if (proxyServer !== undefined && /[@\s\0]/u.test(proxyServer)) throw new Error("proxyServer must not contain credentials or whitespace");
  return ["sh", "-c", 'exec "$0" "$@" 3<&0 4>&1 1>&2', chromiumPath, "--remote-debugging-pipe", `--user-data-dir=${userDataDir}`,
    "--no-first-run", "--no-default-browser-check", "--no-sandbox", ...(proxyServer ? [`--proxy-server=${proxyServer}`] : []), ...extraArgs];
}

function frame(payload: Buffer, opcode = 1): Buffer {
  const size = payload.length, header = Buffer.alloc(size < 126 ? 2 : size <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode; header[1] = size < 126 ? size : size <= 65535 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(size, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(size), 2);
  return Buffer.concat([header, payload]);
}

/** Relay one loopback WebSocket to sandbox CDP, capping each message at 64 MiB. No Playwright is loaded. */
export async function startCdpPipeBridge(options: Launch & { openPipe: OpenComputerPipe; env?: Record<string, string>; signal?: AbortSignal }): Promise<{ wsEndpoint: string; close(): Promise<void> }> {
  const { signal, env } = options;
  signal?.throwIfAborted();
  const pipe = await options.openPipe({ argv: chromiumPipeArgv(options), ...(env === undefined ? {} : { env }), ...(signal === undefined ? {} : { signal }) });
  const path = `/devtools/browser/${randomBytes(16).toString("hex")}`;
  const server = createServer((_request, response) => { response.writeHead(404, { Connection: "close" }); response.end(); });
  const peers = new Set<Duplex>();
  let client: Duplex | undefined, closing: Promise<void> | undefined, ended = false, fragmented = false;
  let wire: Buffer = Buffer.alloc(0), closePayload: Buffer = Buffer.alloc(0);
  let parts: Buffer[] = [], length = 0, output: Buffer[] = [], outputLength = 0, queued: Buffer[] = [], queuedLength = 0;
  const stop = () => { void close().catch(() => {}); };
  const fail = (code = 1002) => { closePayload = Buffer.alloc(2); closePayload.writeUInt16BE(code); stop(); };
  function close(): Promise<void> {
    if (closing) return closing;
    ended = true;
    signal?.removeEventListener("abort", stop);
    // Defer pipe.close so a synchronous onExit callback cannot re-enter before closing is assigned.
    closing = Promise.resolve().then(async () => {
      const socket = client;
      const disconnected = socket && !socket.destroyed ? new Promise<void>((resolve) => {
        const timer = setTimeout(() => socket.destroy(), 1000); timer.unref();
        socket.once("close", () => { clearTimeout(timer); resolve(); });
        socket.end(frame(closePayload, 8), () => socket.destroy());
      }) : Promise.resolve();
      for (const peer of peers) if (peer !== socket) peer.destroy();
      wire = Buffer.alloc(0); parts = []; output = []; queued = [];
      await Promise.all([disconnected, new Promise<void>((resolve) => server.close(() => resolve())), Promise.resolve().then(() => pipe.close())]);
    });
    return closing;
  }
  function receive(chunk: Buffer): void {
    if (ended) return;
    wire = wire.length ? Buffer.concat([wire, chunk]) : chunk;
    while (!ended && wire.length >= 2) {
      const first = wire[0]!, tag = wire[1]! & 127, opcode = first & 15, fin = Boolean(first & 128), control = opcode >= 8;
      if ((first & 0x70) || !(wire[1]! & 128) || ![0, 1, 8, 9, 10].includes(opcode) || (control && (!fin || tag > 125))) return fail();
      const offset = tag === 126 ? 4 : tag === 127 ? 10 : 2;
      if (wire.length < offset + 4) return;
      const size = tag === 127 ? wire.readBigUInt64BE(2) : BigInt(tag === 126 ? wire.readUInt16BE(2) : tag);
      if (size > BigInt(MAX_MESSAGE) || (!control && size + BigInt(length) > BigInt(MAX_MESSAGE))) return fail(1009);
      if ((tag === 126 && size < 126n) || (tag === 127 && size < 65536n) || (!control && (opcode === 0 ? !fragmented : fragmented))) return fail();
      const end = offset + 4 + Number(size);
      if (wire.length < end) return;
      const mask = wire.subarray(offset, offset + 4), payload = wire.subarray(offset + 4, end);
      for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!;
      wire = wire.subarray(end);
      if (opcode === 8) {
        if (payload.length === 1) return fail();
        if (payload.length >= 2) {
          const code = payload.readUInt16BE(0);
          if (code < 1000 || code >= 5000 || [1004, 1005, 1006].includes(code) || (code > 1014 && code < 3000)) return fail();
          try { decoder.decode(payload.subarray(2)); } catch { return fail(1007); }
        }
        closePayload = payload; return stop();
      }
      if (opcode === 9) { client!.write(frame(payload, 10)); continue; }
      if (opcode === 10) continue;
      if (payload.length) parts.push(payload);
      length += payload.length; fragmented = !fin;
      if (fin) {
        let text: string;
        try { text = decoder.decode(Buffer.concat(parts, length)); } catch { return fail(1007); }
        parts = []; length = 0;
        try { pipe.write(text + "\0"); } catch { return fail(1011); }
      }
    }
  }
  server.on("connection", (socket) => { peers.add(socket); socket.once("close", () => peers.delete(socket)); if (ended) socket.destroy(); });
  server.on("error", stop);
  server.on("upgrade", (request, socket, head) => {
    const key = request.headers["sec-websocket-key"], address = request.socket.remoteAddress;
    const wrongPath = (Object.hasOwn(request, "url") ? request.url : undefined) !== path;
    if (wrongPath || ended || client || !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address ?? "") || request.method !== "GET" ||
        request.headers.upgrade?.toLowerCase() !== "websocket" || request.headers["sec-websocket-version"] !== "13" ||
        typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/u.test(key) || Buffer.from(key, "base64").length !== 16) {
      socket.on("error", () => {});
      socket.end(`HTTP/1.1 ${wrongPath ? "404 Not Found" : "403 Forbidden"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
      return;
    }
    client = socket;
    socket.on("error", stop); socket.on("end", stop); socket.on("close", stop); socket.on("data", receive);
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    for (const message of queued) socket.write(frame(message));
    queued = []; queuedLength = 0;
    if (head.length) receive(head);
  });
  try {
    signal?.addEventListener("abort", stop, { once: true });
    signal?.throwIfAborted();
    pipe.onExit(stop);
    pipe.onData((chunk) => {
      if (ended) return;
      const data = Buffer.from(chunk);
      let start = 0;
      while (!ended) {
        const delimiter = data.indexOf(0, start), end = delimiter < 0 ? data.length : delimiter;
        outputLength += end - start;
        if (outputLength > MAX_MESSAGE) return fail(1009);
        if (end > start) output.push(data.subarray(start, end));
        if (delimiter < 0) return;
        const message = Buffer.concat(output, outputLength);
        output = []; outputLength = 0;
        if (client) client.write(frame(message));
        else {
          queuedLength += message.length + 2;
          if (queuedLength > MAX_MESSAGE) return fail(1009);
          queued.push(message);
        }
        start = delimiter + 1;
      }
    });
    if (ended) throw new Error("Computer pipe exited before the bridge started");
    await new Promise<void>((resolve, reject) => {
      const onClose = () => reject(new Error("CDP pipe bridge closed during startup"));
      server.once("close", onClose); server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("close", onClose); server.off("error", reject); resolve(); });
    });
    if (ended) throw new Error("CDP pipe bridge closed during startup");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("CDP pipe bridge did not bind a TCP address");
    return { wsEndpoint: `ws://127.0.0.1:${address.port}${path}`, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
