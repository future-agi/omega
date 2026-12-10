// The allowed-origin egress proxy on its own, without a browser: one case per property. Every server is a
// loopback server this file starts; nothing leaves 127.0.0.1.
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { startBrowserOriginPolicyProxy, type BrowserOriginPolicyProxy, type BrowserOriginPolicyProxyDenial } from "./origin-policy-proxy.js";

interface Seen { readonly method: string; readonly url: string; readonly body: string; readonly headers: IncomingMessage["headers"] }

let allowed: Server;
let other: Server;
let allowedOrigin = "";
let otherOrigin = "";
let allowedSeen: Seen[] = [];
let otherSeen: Seen[] = [];
let otherConnections = 0;
const proxies: BrowserOriginPolicyProxy[] = [];
const closers: Array<() => Promise<void>> = [];

function listen(server: Server | NetServer): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function close(server: Server | NetServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function recordingServer(seen: () => Seen[], handle: (request: IncomingMessage, body: string, response: import("node:http").ServerResponse) => void): Server {
  return createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      seen().push({ method: request.method ?? "", url: request.url ?? "", body, headers: request.headers });
      handle(request, body, response);
    });
  });
}

async function proxyFor(origins: readonly string[], extra: Partial<Parameters<typeof startBrowserOriginPolicyProxy>[0]> = {}): Promise<{ proxy: BrowserOriginPolicyProxy; denials: BrowserOriginPolicyProxyDenial[] }> {
  const denials: BrowserOriginPolicyProxyDenial[] = [];
  const proxy = await startBrowserOriginPolicyProxy({
    allows: (url) => { try { return origins.includes(new URL(url).origin.replace(/^ws/u, "http")); } catch { return false; } },
    onDenied: (denial) => denials.push(denial),
    ...extra
  });
  proxies.push(proxy);
  return { proxy, denials };
}

/** One absolute-form request through the proxy, as a browser sends it. */
function viaProxy(proxy: BrowserOriginPolicyProxy, url: string, method = "GET", body?: string): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), method, path: url, headers: { host: new URL(url).host } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += String(chunk); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

/** Opens a CONNECT tunnel, sends `first`, and reports whether the tunnel stayed open for an answer. */
function tunnel(proxy: BrowserOriginPolicyProxy, authority: string, first: Buffer): Promise<{ established: boolean; reply: string }> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve) => {
    const socket = netConnect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) });
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (text.includes("\r\n\r\n") && !text.includes("|sent")) {
        text += "|sent";
        socket.write(first);
      }
    });
    socket.on("close", () => resolve({ established: text.startsWith("HTTP/1.1 200"), reply: text }));
    socket.on("error", () => undefined);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    setTimeout(() => socket.destroy(), 1_500);
  });
}

beforeAll(async () => {
  other = recordingServer(() => otherSeen, (_request, _body, response) => { response.end("other origin reached"); });
  other.on("connection", () => { otherConnections += 1; });
  otherOrigin = `http://127.0.0.1:${await listen(other)}`;
  allowed = recordingServer(() => allowedSeen, (request, body, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: `${otherOrigin}/target` });
      response.end();
      return;
    }
    if (request.url === "/stream") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: first\n\n");
      setTimeout(() => response.end("data: last\n\n"), 400);
      return;
    }
    response.end(`${request.method} ${body}`);
  });
  allowedOrigin = `http://127.0.0.1:${await listen(allowed)}`;
});

afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  await Promise.all(closers.splice(0).map((closeIt) => closeIt()));
  allowedSeen = [];
  otherSeen = [];
  otherConnections = 0;
});

afterAll(async () => {
  await Promise.all([close(allowed), close(other)]);
});

describe("allowed-origin egress proxy", () => {
  it("answers a request to an unlisted origin locally with the 451 refusal page and never contacts that origin", async () => {
    const { proxy, denials } = await proxyFor([allowedOrigin]);
    const response = await viaProxy(proxy, `${otherOrigin}/secret?x=1`);
    expect(response.status).toBe(451);
    expect(response.body).toContain("Blocked by managed browser allowed-origin policy.");
    expect(response.headers["content-security-policy"]).toContain("sandbox");
    expect(denials).toEqual([{ url: `${otherOrigin}/secret?x=1` }]);
    expect(otherConnections).toBe(0);
  });

  it("returns an allowed origin's redirect to the browser as it is and does not follow it", async () => {
    const { proxy } = await proxyFor([allowedOrigin]);
    const response = await viaProxy(proxy, `${allowedOrigin}/redirect`);
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`${otherOrigin}/target`);
    expect(otherConnections).toBe(0);
  });

  it("forwards an allowed POST with its method and body unchanged", async () => {
    const { proxy } = await proxyFor([allowedOrigin]);
    const response = await viaProxy(proxy, `${allowedOrigin}/form`, "POST", "secret=kept");
    expect(response.body).toBe("POST secret=kept");
    expect(allowedSeen).toEqual([expect.objectContaining({ method: "POST", url: "/form", body: "secret=kept" })]);
  });

  it("streams an allowed response: the first chunk arrives before the origin ends it", async () => {
    const { proxy } = await proxyFor([allowedOrigin]);
    const proxyUrl = new URL(proxy.server);
    const firstChunkAt = await new Promise<number>((resolve, reject) => {
      const started = Date.now();
      const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), path: `${allowedOrigin}/stream` }, (response) => {
        response.once("data", () => resolve(Date.now() - started));
        response.resume();
      });
      request.on("error", reject);
      request.end();
    });
    expect(firstChunkAt).toBeLessThan(350);
  });

  it("names the destination of a refused request from Sec-Fetch-Dest", async () => {
    const { proxy, denials } = await proxyFor([allowedOrigin]);
    const proxyUrl = new URL(proxy.server);
    await new Promise<void>((resolve) => {
      const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), path: `${otherOrigin}/doc`, headers: { "sec-fetch-dest": "iframe" } }, (response) => {
        response.resume();
        response.on("end", () => resolve());
      });
      request.end();
    });
    expect(denials).toEqual([{ url: `${otherOrigin}/doc`, resourceType: "document", subframe: true }]);
  });

  it("marks a refused frame as one, and a refused top-level document or an unlabelled request as not", async () => {
    const { proxy, denials } = await proxyFor([allowedOrigin]);
    const proxyUrl = new URL(proxy.server);
    const send = (path: string, dest?: string): Promise<void> => new Promise<void>((resolve) => {
      const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), path, headers: dest === undefined ? {} : { "sec-fetch-dest": dest } }, (response) => {
        response.resume();
        response.on("end", () => resolve());
      });
      request.end();
    });
    await send(`${otherOrigin}/frame`, "frame");
    await send(`${otherOrigin}/iframe`, "iframe");
    await send(`${otherOrigin}/top`, "document");
    await send(`${otherOrigin}/none`);
    expect(denials.map((denial) => [denial.url.slice(otherOrigin.length), denial.resourceType, denial.subframe])).toEqual([
      ["/frame", "document", true], ["/iframe", "document", true], ["/top", "document", undefined], ["/none", undefined, undefined]
    ]);
  });

  it("closes a tunnel to an unlisted host and port before connecting to it", async () => {
    const { proxy, denials } = await proxyFor([allowedOrigin]);
    const result = await tunnel(proxy, new URL(otherOrigin).host, Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05]));
    expect(result.reply).not.toContain("other origin reached");
    expect(denials).toEqual([{ url: `https://${new URL(otherOrigin).host}/`, tunnel: true }]);
    expect(otherConnections).toBe(0);
  });

  it("checks a tunnel's scheme from its first bytes: plain text to an https-only origin is refused", async () => {
    const tls = createNetServer();
    let tlsConnections = 0;
    tls.on("connection", (socket) => { tlsConnections += 1; socket.destroy(); });
    const port = await listen(tls);
    closers.push(() => close(tls));
    const { proxy, denials } = await proxyFor([`https://127.0.0.1:${port}`]);
    await tunnel(proxy, `127.0.0.1:${port}`, Buffer.from("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
    expect(denials).toEqual([{ url: `http://127.0.0.1:${port}/`, tunnel: true }]);
    expect(tlsConnections).toBe(0);
  });

  it("tunnels TLS to an allowed https origin, first bytes included", async () => {
    const tls = createNetServer();
    const received: Buffer[] = [];
    tls.on("connection", (socket) => { socket.on("data", (chunk) => { received.push(chunk); socket.end("pong"); }); });
    const port = await listen(tls);
    closers.push(() => close(tls));
    const { proxy, denials } = await proxyFor([`https://127.0.0.1:${port}`]);
    const hello = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x02, 0xab, 0xcd]);
    const result = await tunnel(proxy, `127.0.0.1:${port}`, hello);
    expect(result.established).toBe(true);
    expect(Buffer.concat(received).equals(hello)).toBe(true);
    expect(result.reply).toContain("pong");
    expect(denials).toEqual([]);
  });

  it("refuses a WebSocket upgrade to an unlisted origin and forwards one to an allowed origin", async () => {
    const upgrades: string[] = [];
    const ws = createServer();
    ws.on("upgrade", (request, socket: Socket) => { upgrades.push(request.url ?? ""); socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"); });
    const port = await listen(ws);
    closers.push(() => close(ws));
    const { proxy, denials } = await proxyFor([`http://127.0.0.1:${port}`]);
    const upgrade = (url: string): Promise<string> => new Promise((resolve) => {
      const proxyUrl = new URL(proxy.server);
      const socket = netConnect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) });
      let text = "";
      socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
      socket.on("close", () => resolve(text));
      socket.on("error", () => undefined);
      socket.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 7).toString("base64")}\r\n\r\n`);
      setTimeout(() => socket.destroy(), 800);
    });
    expect(await upgrade(`ws://127.0.0.1:${port}/socket`)).toContain("101 Switching Protocols");
    expect(await upgrade(`${otherOrigin.replace("http", "ws")}/socket`)).toContain("403 Forbidden");
    expect(upgrades).toEqual(["/socket"]);
    expect(denials).toEqual([{ url: `${otherOrigin.replace("http", "ws")}/socket`, resourceType: "websocket" }]);
    expect(otherConnections).toBe(0);
  });

  it("refuses a request addressed to the proxy itself", async () => {
    const { proxy, denials } = await proxyFor([allowedOrigin]);
    const response = await viaProxy(proxy, `${proxy.server}/loop`);
    expect(response.status).toBe(451);
    expect(denials).toEqual([{ url: `${proxy.server}/loop` }]);
  });

  it("forwards allowed traffic through the caller's http proxy with its credentials; a refused request never reaches it", async () => {
    const upstreamSeen: Seen[] = [];
    const upstream = recordingServer(() => upstreamSeen, (_request, _body, response) => { response.end("via upstream"); });
    const port = await listen(upstream);
    closers.push(() => close(upstream));
    const { proxy } = await proxyFor([allowedOrigin], { upstream: { server: `127.0.0.1:${port}`, username: "u", password: "p" } });
    expect((await viaProxy(proxy, `${allowedOrigin}/page`)).body).toBe("via upstream");
    expect((await viaProxy(proxy, `${otherOrigin}/page`)).status).toBe(451);
    expect(upstreamSeen).toEqual([expect.objectContaining({ url: `${allowedOrigin}/page` })]);
    expect(upstreamSeen[0]!.headers["proxy-authorization"]).toBe(`Basic ${Buffer.from("u:p").toString("base64")}`);
    expect(allowedSeen).toEqual([]);
  });

  it("tunnels allowed traffic through the caller's socks5 proxy", async () => {
    const requested: string[] = [];
    const socks = createNetServer((client) => {
      client.once("data", () => {
        client.write(Buffer.from([5, 0]));
        client.once("data", (request) => {
          const length = request[4]!;
          const host = request.subarray(5, 5 + length).toString();
          const port = request.readUInt16BE(5 + length);
          requested.push(`${host}:${port}`);
          // The name travels to the SOCKS server unresolved; this one serves every name from loopback.
          const target = netConnect({ host: "127.0.0.1", port }, () => {
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            client.pipe(target).pipe(client);
          });
          target.on("error", () => client.destroy());
        });
      });
    });
    const port = await listen(socks);
    closers.push(() => close(socks));
    const { proxy } = await proxyFor(["http://localhost:" + new URL(allowedOrigin).port], { upstream: { server: `socks5://127.0.0.1:${port}` } });
    const response = await viaProxy(proxy, `http://localhost:${new URL(allowedOrigin).port}/via-socks`);
    expect(response.body).toBe("GET ");
    expect(requested).toEqual([`localhost:${new URL(allowedOrigin).port}`]);
  });

  it("signs in to the caller's socks5 proxy with its username and password (RFC 1929)", async () => {
    const credentials: string[] = [];
    const socks = createNetServer((client) => {
      client.once("data", (greeting) => {
        client.write(Buffer.from([5, greeting.includes(2) ? 2 : 0xff]));
        client.once("data", (auth) => {
          const user = auth.subarray(2, 2 + auth[1]!).toString();
          const pass = auth.subarray(3 + auth[1]!, 3 + auth[1]! + auth[2 + auth[1]!]!).toString();
          credentials.push(`${user}:${pass}`);
          client.write(Buffer.from([1, 0]));
          client.once("data", (request) => {
            const port = request.readUInt16BE(5 + request[4]!);
            const target = netConnect({ host: "127.0.0.1", port }, () => {
              client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
              client.pipe(target).pipe(client);
            });
            target.on("error", () => client.destroy());
          });
        });
      });
    });
    const port = await listen(socks);
    closers.push(() => close(socks));
    const allowedPort = new URL(allowedOrigin).port;
    const { proxy } = await proxyFor([`http://localhost:${allowedPort}`], { upstream: { server: `socks5://127.0.0.1:${port}`, username: "agent", password: "fixture-pass" } });
    expect((await viaProxy(proxy, `http://localhost:${allowedPort}/signed-in`)).body).toBe("GET ");
    expect(credentials).toEqual(["agent:fixture-pass"]);
  });

  it("sends a host on the caller's bypass list directly instead of through the caller's proxy", async () => {
    const { proxy } = await proxyFor([allowedOrigin], { upstream: { server: "127.0.0.1:9", bypass: "127.0.0.1" } });
    expect((await viaProxy(proxy, `${allowedOrigin}/direct`)).body).toBe("GET ");
    expect(allowedSeen).toEqual([expect.objectContaining({ url: "/direct" })]);
  });

  // The caller's proxy here (port 9) accepts nothing, so only a host the bypass rule matches is answered.
  it.each([
    ["an address range", "10.0.0.0/8,127.0.0.0/8", "127.0.0.1"],
    ["<local>, a host name without a dot", "<local>", "localhost"],
    ["a host pattern with a wildcard", "127.0.*", "127.0.0.1"],
    ["a rule naming the request's scheme and port", "http://127.0.0.1:PORT", "127.0.0.1"]
  ])("sends a host matched by %s on the caller's bypass list directly", async (_label, rule, host) => {
    const port = new URL(allowedOrigin).port;
    const origin = `http://${host}:${port}`;
    const { proxy } = await proxyFor([origin], { upstream: { server: "127.0.0.1:9", bypass: rule.replace("PORT", port) } });
    expect((await viaProxy(proxy, `${origin}/direct`)).body).toBe("GET ");
    expect(allowedSeen).toEqual([expect.objectContaining({ url: "/direct" })]);
  });

  it("keeps a bypass rule to its scheme: a TLS tunnel to a host bypassed for http: goes through the caller's proxy", async () => {
    const connects: string[] = [];
    const upstream = createServer();
    upstream.on("connect", (request, socket: Socket) => { connects.push(request.url ?? ""); socket.destroy(); });
    const port = await listen(upstream);
    closers.push(() => close(upstream));
    const tls = createNetServer((socket) => socket.destroy());
    const tlsPort = await listen(tls);
    closers.push(() => close(tls));
    const { proxy } = await proxyFor([`https://127.0.0.1:${tlsPort}`], { upstream: { server: `127.0.0.1:${port}`, bypass: "http://127.0.0.1" } });
    await tunnel(proxy, `127.0.0.1:${tlsPort}`, Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05]));
    expect(connects).toEqual([`127.0.0.1:${tlsPort}`]);
  });

  it("refuses a caller proxy scheme it cannot forward through", async () => {
    await expect(proxyFor([allowedOrigin], { upstream: { server: "socks4://127.0.0.1:1080" } })).rejects.toThrow(
      "allowedOrigins forwards through an http:, https: or socks5: proxy; the configured proxy uses socks4:."
    );
  });
});
