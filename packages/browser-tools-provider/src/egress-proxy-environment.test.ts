// The egress proxy's upstream from the process's proxy variables (HTTPS_PROXY, HTTP_PROXY, NO_PROXY) and its
// per-launch secret, without a browser: one case per property. Every server is a loopback server this file starts;
// the upstream proxy forwards nothing anywhere. Proxy credentials are fixtures built from constants, and the cases
// assert that they never reach an error, a response or a log line.
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { environmentEgressProxies, environmentNoProxy } from "./egress-proxy-upstream.js";
import { startBrowserOriginPolicyProxy, type BrowserOriginPolicyProxy, type BrowserOriginPolicyProxyDenial } from "./origin-policy-proxy.js";

const USER = ["env", "proxy", "user"].join("-");
const PASS = ["env", "proxy", "pass", "fixture"].join("-");
const SECRET_FORMS = [PASS, encodeURIComponent(PASS), Buffer.from(`${USER}:${PASS}`).toString("base64")];
const LAUNCH = { username: "omega-launch", password: ["launch", "secret", "fixture"].join("-") };

let allowed: Server;
let other: Server;
let allowedOrigin = "";
let otherOrigin = "";
const allowedSeen: string[] = [];
const otherSeen: string[] = [];
const proxies: BrowserOriginPolicyProxy[] = [];
const closers: Array<() => Promise<void>> = [];

function listen(server: Server | NetServer): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function close(server: Server | NetServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

beforeAll(async () => {
  allowed = createServer((request, response) => {
    allowedSeen.push(`${request.method} ${request.url}`);
    response.end("allowed origin");
  });
  other = createServer((request, response) => {
    otherSeen.push(`${request.method} ${request.url}`);
    response.end("other origin reached");
  });
  allowedOrigin = `http://127.0.0.1:${await listen(allowed)}`;
  otherOrigin = `http://127.0.0.1:${await listen(other)}`;
});

afterEach(async () => {
  allowedSeen.length = 0;
  otherSeen.length = 0;
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  for (const closer of closers.splice(0)) await closer();
});

afterAll(async () => {
  await Promise.all([allowed, other].map(close));
});

/** A local stand-in for a corporate proxy: records what it is asked and answers itself, forwarding nothing. */
async function upstreamProxy(): Promise<{ address: string; seen: { line: string; authorization: string | undefined }[] }> {
  const seen: { line: string; authorization: string | undefined }[] = [];
  const server = createServer((request, response) => {
    seen.push({ line: `${request.method} ${request.url}`, authorization: request.headers["proxy-authorization"] });
    request.resume();
    response.end("via upstream");
  });
  server.on("connect", (request: IncomingMessage, socket: Socket) => {
    seen.push({ line: `CONNECT ${request.url}`, authorization: request.headers["proxy-authorization"] });
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  const port = await listen(server);
  closers.push(() => close(server));
  return { address: `127.0.0.1:${port}`, seen };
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

function viaProxy(proxy: BrowserOriginPolicyProxy, url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), path: url, headers: { host: new URL(url).host, ...headers } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += String(chunk); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
    });
    request.on("error", reject);
    request.end();
  });
}

/** Writes `head` on a raw connection to the proxy and returns everything it answered before closing. */
function raw(proxy: BrowserOriginPolicyProxy, head: string): Promise<string> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve) => {
    const socket = netConnect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) });
    let text = "";
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
    socket.on("close", () => resolve(text));
    socket.on("error", () => undefined);
    socket.write(head);
    setTimeout(() => socket.destroy(), 1_500);
  });
}

/** `scheme://USER:PASS@hostPort/`, put together at run time so no credential-shaped URL is written in the source. */
function credentialed(hostPort: string, scheme = "http"): string {
  const url = new URL(`${scheme}://${hostPort}`);
  url.username = USER;
  url.password = PASS;
  return url.href;
}

function basic(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

describe("environmentEgressProxies", () => {
  it("reads the lower-case name first, takes an empty value as none, and falls back to the http proxy for https", () => {
    expect(environmentEgressProxies({ http_proxy: "http://lower:1", HTTP_PROXY: "http://upper:1" })).toEqual({
      http: { server: "http://lower:1" }, httpSource: "http_proxy", https: { server: "http://lower:1" }, httpsSource: "http_proxy"
    });
    expect(environmentEgressProxies({ HTTP_PROXY: "http://upper:1", HTTPS_PROXY: "http://secure:1", NO_PROXY: "a.example" })).toEqual({
      http: { server: "http://upper:1" }, httpSource: "HTTP_PROXY", https: { server: "http://secure:1" }, httpsSource: "HTTPS_PROXY", noProxy: "a.example"
    });
    expect(environmentEgressProxies({ https_proxy: "", HTTPS_PROXY: "http://ignored:1" })).toBeUndefined();
    expect(environmentEgressProxies({ NO_PROXY: "*" })).toBeUndefined();
    expect(environmentEgressProxies({ no_proxy: "lower", NO_PROXY: "upper", https_proxy: "http://s:1" })?.noProxy).toBe("lower");
  });
});

describe("environmentNoProxy", () => {
  it.each([
    ["", "a.example", 80, false],
    ["*", "a.example", 80, true],
    ["a.example", "a.example", 443, true],
    ["a.example", "b.a.example", 80, false],
    [".a.example", "b.a.example", 80, true],
    [".a.example", "a.example", 80, false],
    ["*.a.example", "b.a.example", 80, true],
    ["A.Example", "a.example", 80, true],
    ["a.example:8080", "a.example", 8080, true],
    ["a.example:8080", "a.example", 80, false],
    ["x.example, a.example", "a.example", 80, true],
    ["x.example a.example", "a.example", 80, true],
    ["[::1]", "::1", 80, true],
    ["127.0.0.1", "127.0.0.1", 9, true]
  ] as const)("NO_PROXY %j and %s:%i skip the proxy: %s", (list, host, port, skipped) => {
    expect(environmentNoProxy(list)({ host, port })).toBe(skipped);
  });
});

describe("the egress proxy's upstream from the proxy variables", () => {
  it("sends an allowed http request through HTTP_PROXY with its credentials, and a refused one nowhere", async () => {
    const upstream = await upstreamProxy();
    const environment = environmentEgressProxies({ HTTP_PROXY: credentialed(upstream.address) })!;
    const { proxy, denials } = await proxyFor([allowedOrigin], { environment });
    expect((await viaProxy(proxy, `${allowedOrigin}/page`)).body).toBe("via upstream");
    expect((await viaProxy(proxy, `${otherOrigin}/page`)).status).toBe(451);
    expect(upstream.seen).toEqual([{ line: `GET ${allowedOrigin}/page`, authorization: basic(USER, PASS) }]);
    expect(denials).toEqual([{ url: `${otherOrigin}/page` }]);
    expect(otherSeen).toEqual([]);
  });

  it("checks allowedOrigins before NO_PROXY: NO_PROXY=* sends an allowed request direct and still refuses an unlisted one", async () => {
    const upstream = await upstreamProxy();
    const environment = environmentEgressProxies({ HTTP_PROXY: `http://${upstream.address}`, NO_PROXY: "*" })!;
    const { proxy } = await proxyFor([allowedOrigin], { environment });
    expect((await viaProxy(proxy, `${allowedOrigin}/direct`)).body).toBe("allowed origin");
    expect((await viaProxy(proxy, `${otherOrigin}/listed-nowhere`)).status).toBe(451);
    expect(allowedSeen).toEqual(["GET /direct"]);
    expect(otherSeen).toEqual([]);
    expect(upstream.seen).toEqual([]);
  });

  it("applies a NO_PROXY entry with a port to the upstream hop only", async () => {
    const upstream = await upstreamProxy();
    const allowedPort = new URL(allowedOrigin).port;
    const environment = environmentEgressProxies({ http_proxy: `http://${upstream.address}`, no_proxy: `127.0.0.1:${allowedPort}` })!;
    const { proxy } = await proxyFor([allowedOrigin, otherOrigin], { environment });
    expect((await viaProxy(proxy, `${allowedOrigin}/listed`)).body).toBe("allowed origin");
    expect((await viaProxy(proxy, `${otherOrigin}/not-listed`)).body).toBe("via upstream");
    expect(upstream.seen.map((entry) => entry.line)).toEqual([`GET ${otherOrigin}/not-listed`]);
    expect(otherSeen).toEqual([]);
  });

  it("opens an https tunnel through HTTPS_PROXY", async () => {
    const upstream = await upstreamProxy();
    const environment = environmentEgressProxies({ HTTPS_PROXY: credentialed(upstream.address) })!;
    const target = `127.0.0.1:${new URL(allowedOrigin).port}`;
    const { proxy } = await proxyFor([`https://${target}`], { environment });
    await raw(proxy, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${String.fromCharCode(0x16, 0x03, 0x01)}`);
    expect(upstream.seen).toEqual([{ line: `CONNECT ${target}`, authorization: basic(USER, PASS) }]);
  });

  it("refuses a proxy variable it cannot forward through, naming the variable and never the value", async () => {
    const values = [
      { env: { HTTPS_PROXY: credentialed("127.0.0.1:21", "ftp") }, message: "allowedOrigins forwards through an http:, https: or socks5: proxy; HTTPS_PROXY uses ftp:." },
      { env: { http_proxy: `${credentialed("127.0.0.1:1")}`.replace("127.0.0.1:1/", "[bad host") }, message: "allowedOrigins cannot read http_proxy as a proxy URL." },
      { env: { HTTP_PROXY: credentialed("127.0.0.1:1").replace(PASS, "%E0%A4%A") }, message: "allowedOrigins cannot read the credentials in HTTP_PROXY." }
    ];
    for (const { env, message } of values) {
      const error = await proxyFor([allowedOrigin], { environment: environmentEgressProxies(env)! }).then(() => undefined, (thrown: unknown) => thrown as Error);
      expect(error?.message).toBe(message);
      const everything = `${error?.message} ${error?.stack} ${JSON.stringify(error)} ${JSON.stringify(Object.getOwnPropertyNames(error).map((name) => String((error as unknown as Record<string, unknown>)[name])))}`;
      for (const form of SECRET_FORMS) expect(everything).not.toContain(form);
    }
  });

  it("never writes the upstream's credentials to an answer or a log line when the upstream fails", async () => {
    const writes: string[] = [];
    const spies = [
      vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { writes.push(String(chunk)); return true; }),
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { writes.push(String(chunk)); return true; }),
      ...(["log", "warn", "error", "info", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { writes.push(args.map(String).join(" ")); }))
    ];
    try {
      const dead = createNetServer((socket) => socket.destroy());
      const deadPort = await listen(dead);
      closers.push(() => close(dead));
      const environment = environmentEgressProxies({ HTTP_PROXY: credentialed(`127.0.0.1:${deadPort}`), HTTPS_PROXY: credentialed(`127.0.0.1:${deadPort}`) })!;
      const target = `127.0.0.1:${new URL(allowedOrigin).port}`;
      const { proxy } = await proxyFor([allowedOrigin, `https://${target}`], { environment });
      const answer = await viaProxy(proxy, `${allowedOrigin}/via-dead-upstream`);
      const tunnel = await raw(proxy, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${String.fromCharCode(0x16, 0x03, 0x01)}`);
      expect(answer.status).toBe(502);
      for (const text of [answer.body, JSON.stringify(answer.headers), tunnel, ...writes]) {
        for (const form of SECRET_FORMS) expect(text).not.toContain(form);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("the egress proxy's per-launch secret", () => {
  it("answers 407 with Proxy-Authenticate: Basic and Connection: close to a request without it, before reading its target", async () => {
    const { proxy, denials } = await proxyFor([allowedOrigin], { credentials: LAUNCH });
    for (const headers of [{}, { "proxy-authorization": basic(LAUNCH.username, "wrong") }, { "proxy-authorization": `Bearer ${LAUNCH.password}` }]) {
      for (const url of [`${allowedOrigin}/no-secret`, `${otherOrigin}/no-secret`]) {
        const answer = await viaProxy(proxy, url, headers);
        expect(answer.status).toBe(407);
        expect(answer.headers["proxy-authenticate"]).toBe('Basic realm="Omega browser egress"');
        expect(answer.headers.connection).toBe("close");
      }
    }
    expect(allowedSeen).toEqual([]);
    expect(otherSeen).toEqual([]);
    expect(denials).toEqual([]);
  });

  it("serves a request that carries it, and still refuses an unlisted origin", async () => {
    const { proxy, denials } = await proxyFor([allowedOrigin], { credentials: LAUNCH });
    const authorization = { "proxy-authorization": basic(LAUNCH.username, LAUNCH.password) };
    expect((await viaProxy(proxy, `${allowedOrigin}/with-secret`, authorization)).body).toBe("allowed origin");
    expect((await viaProxy(proxy, `${otherOrigin}/with-secret`, authorization)).status).toBe(451);
    expect(allowedSeen).toEqual(["GET /with-secret"]);
    expect(denials).toEqual([{ url: `${otherOrigin}/with-secret` }]);
  });

  it("answers 407 to a CONNECT tunnel and a WebSocket Upgrade without it, and opens neither", async () => {
    const upgrades: string[] = [];
    const ws = createServer();
    ws.on("upgrade", (request, socket: Socket) => { upgrades.push(request.url ?? ""); socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"); });
    const wsPort = await listen(ws);
    closers.push(() => close(ws));
    const target = `127.0.0.1:${wsPort}`;
    const { proxy, denials } = await proxyFor([`http://${target}`], { credentials: LAUNCH });
    const upgrade = (authorization: string): string =>
      `GET ws://${target}/socket HTTP/1.1\r\nHost: ${target}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 7).toString("base64")}\r\n${authorization}\r\n`;
    const refused = 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Omega browser egress"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
    expect(await raw(proxy, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\nGET / HTTP/1.1\r\n\r\n`)).toBe(refused);
    expect(await raw(proxy, upgrade(""))).toBe(refused);
    expect(await raw(proxy, upgrade(`Proxy-Authorization: ${basic(LAUNCH.username, LAUNCH.password)}\r\n`))).toContain("101 Switching Protocols");
    expect(upgrades).toEqual(["/socket"]);
    expect(denials).toEqual([]);
  });
});
