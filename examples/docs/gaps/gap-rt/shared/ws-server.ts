/**
 * A WebSocket server on loopback, for the tests of the realtime transport pages.
 *
 * `startLoopbackWebSocketServer(onConnection)` listens on 127.0.0.1 and speaks the WebSocket protocol
 * (RFC 6455): the upgrade handshake, masked client frames, binary and text messages, ping and close.
 * Each connection is handed to `onConnection` as a `ServerSocket`, which has the `on("message")` and
 * `send` shape of a `ws`-style socket, so `new WebSocketRealtimeTransport(socket)` works on it as it
 * does on a production server socket. Clients connect with Node's global `WebSocket`. Nothing leaves
 * the machine.
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** The server's end of one connection, shaped like a `ws` socket. */
export interface ServerSocket {
  send(data: Uint8Array | ArrayBuffer | string): void;
  on(event: "message", listener: (data: unknown) => void): void;
  close(): void;
}

export interface LoopbackWebSocketServer {
  /** `ws://127.0.0.1:<port>`. */
  readonly url: string;
  /** Close every connection and stop listening. */
  close(): Promise<void>;
}

function frame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const header = length < 126 ? Buffer.alloc(2) : length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  if (length < 126) header[1] = length;
  else if (length < 65536) {
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, Buffer.from(payload)]);
}

function accept(socket: Socket, request: IncomingMessage, onConnection: (socket: ServerSocket) => void): void {
  const key = request.headers["sec-websocket-key"];
  if (typeof key !== "string") {
    socket.destroy();
    return;
  }
  const acceptKey = createHash("sha1").update(key + GUID).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
  );
  const listeners: Array<(data: unknown) => void> = [];
  let buffered = Buffer.alloc(0);
  let open = true;
  const serverSocket: ServerSocket = {
    send(data) {
      if (!open) return;
      if (typeof data === "string") socket.write(frame(0x1, Buffer.from(data)));
      else socket.write(frame(0x2, data instanceof ArrayBuffer ? new Uint8Array(data) : data));
    },
    on(_event, listener) {
      listeners.push(listener);
    },
    close() {
      if (!open) return;
      open = false;
      socket.end(frame(0x8, new Uint8Array(0)));
    }
  };
  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (buffered.length < 2) return;
      const opcode = buffered[0]! & 0x0f;
      let length = buffered[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffered.length < 4) return;
        length = buffered.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffered.length < 10) return;
        length = Number(buffered.readBigUInt64BE(2));
        offset = 10;
      }
      const masked = (buffered[1]! & 0x80) !== 0;
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffered.length < offset + length) return;
      const payload = Buffer.from(buffered.subarray(offset, offset + length));
      if (masked) {
        for (let i = 0; i < payload.length; i += 1) payload[i]! ^= buffered[maskOffset + (i % 4)]!;
      }
      buffered = buffered.subarray(offset + length);
      if (opcode === 0x8) {
        serverSocket.close();
        return;
      }
      if (opcode === 0x9) {
        socket.write(frame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) for (const listener of [...listeners]) listener(payload.toString("utf8"));
      if (opcode === 0x2) for (const listener of [...listeners]) listener(new Uint8Array(payload));
    }
  });
  socket.on("close", () => {
    open = false;
  });
  socket.on("error", () => {
    open = false;
  });
  onConnection(serverSocket);
}

/** Listen on a free loopback port. `onConnection` receives each accepted connection. */
export async function startLoopbackWebSocketServer(
  onConnection: (socket: ServerSocket) => void
): Promise<LoopbackWebSocketServer> {
  const sockets = new Set<Socket>();
  const server = createServer((_request, response) => {
    response.writeHead(426).end();
  });
  server.on("upgrade", (request, socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    accept(socket, request, onConnection);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      })
  };
}

/** Open a client `WebSocket` and resolve once it is open. */
export function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => resolve(socket), { once: true });
    socket.addEventListener("error", () => reject(new Error(`could not open ${url}`)), { once: true });
  });
}
