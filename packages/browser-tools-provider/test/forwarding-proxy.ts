// A loopback forwarding proxy for the Chromium the live tests attach to under allowedOrigins, which must run behind
// one proxy for every host (attached-chromium-boundary.ts). It relays requests, CONNECT tunnels and WebSocket
// upgrades to loopback hosts only, answers 403 for any other host (so nothing leaves the machine, the browser's own
// requests included), and records each request line it receives.
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";

export interface ForwardingProxy {
  /** `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** The switches that put a Chromium behind this proxy for every host, loopback included. */
  readonly args: readonly string[];
  /** Every request line received, in order: `GET http://…`, `CONNECT host:port`. */
  readonly requests: string[];
  close(): Promise<void>;
}

function loopback(host: string): boolean {
  const bare = host.replace(/^\[|\]$/gu, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127\.\d+\.\d+\.\d+$/u.test(bare);
}

function splitHostPort(target: string): { readonly host: string; readonly port: number } {
  const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/u.exec(target);
  return match === null ? { host: target, port: 0 } : { host: match[1]!.replace(/^\[|\]$/gu, ""), port: Number(match[2]) };
}

export async function startForwardingProxy(options: { readonly blockedPorts?: readonly number[] } = {}): Promise<ForwardingProxy> {
  // A denied fixture endpoint may also be on loopback in an isolated network namespace. Its port
  // must remain denied even there; allowing all loopback is only the default for other callers.
  const allowed = (host: string, port: number): boolean => loopback(host) && !options.blockedPorts?.includes(port);
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
  };
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "GET"} ${request.url ?? ""}`);
    let target: URL;
    try {
      target = new URL(request.url ?? "");
    } catch {
      response.writeHead(400);
      response.end();
      return;
    }
    if (!allowed(target.hostname, target.port === "" ? 80 : Number(target.port))) {
      response.writeHead(403);
      response.end();
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const upstream = httpRequest(
      { host: target.hostname.replace(/^\[|\]$/gu, ""), port: target.port === "" ? 80 : Number(target.port), path: `${target.pathname}${target.search}`, method: request.method, headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      }
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.pipe(upstream);
  });
  const tunnel = (socket: Socket, host: string, port: number, first: string | undefined, head: Buffer): void => {
    track(socket);
    if (!allowed(host, port) || port === 0) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const upstream = netConnect({ host, port }, () => {
      if (first === undefined) socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      else upstream.write(first);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    track(upstream);
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  };
  server.on("connect", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    requests.push(`CONNECT ${request.url ?? ""}`);
    const { host, port } = splitHostPort(request.url ?? "");
    tunnel(socket, host, port, undefined, head);
  });
  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    requests.push(`${request.method ?? "GET"} ${request.url ?? ""} (upgrade)`);
    let target: URL;
    try {
      target = new URL(request.url ?? "");
    } catch {
      socket.destroy();
      return;
    }
    const lines = [`${request.method ?? "GET"} ${target.pathname}${target.search} HTTP/1.1`];
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      if (/^proxy-/iu.test(request.rawHeaders[index]!)) continue;
      lines.push(`${request.rawHeaders[index]!}: ${request.rawHeaders[index + 1]!}`);
    }
    tunnel(socket, target.hostname.replace(/^\[|\]$/gu, ""), target.port === "" ? 80 : Number(target.port), `${lines.join("\r\n")}\r\n\r\n`, head);
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    args: [`--proxy-server=${url}`, "--proxy-bypass-list=<-loopback>"],
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
