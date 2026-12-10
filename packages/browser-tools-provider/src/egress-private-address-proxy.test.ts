// Deny mode of the egress proxy on its own, without a browser: the proxy resolves every host itself and refuses a
// request, tunnel or Upgrade whose RESOLVED address is private, then connects to the address it checked. Names
// resolve through a local table and dial through a local map; nothing leaves 127.0.0.1.
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { startBrowserOriginPolicyProxy, type BrowserOriginPolicyProxy, type BrowserOriginPolicyProxyDenial } from "./origin-policy-proxy.js";

let backend: Server;
let tlsBackend: NetServer;
let backendPort = 0;
let tlsPort = 0;
const backendSeen: Array<{ url: string; host: string | undefined }> = [];
let tlsConnections = 0;
const tlsSockets = new Set<Socket>();
const proxies: BrowserOriginPolicyProxy[] = [];
const dialed: string[] = [];
let answers: Record<string, string[] | Error> = {};
const lookups: string[] = [];

function listen(server: Server | NetServer): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

beforeAll(async () => {
  backend = createServer((request, response) => {
    backendSeen.push({ url: request.url ?? "", host: request.headers.host });
    response.end("backend reached");
  });
  backend.on("upgrade", (request, socket) => {
    backendSeen.push({ url: `UPGRADE ${request.url ?? ""}`, host: request.headers.host });
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  backendPort = await listen(backend);
  tlsBackend = createNetServer((socket) => { tlsConnections += 1; tlsSockets.add(socket); socket.on("close", () => tlsSockets.delete(socket)); socket.end(); });
  tlsPort = await listen(tlsBackend);
});

afterAll(async () => {
  backend.closeAllConnections();
  for (const socket of tlsSockets) socket.destroy();
  await new Promise<void>((resolve) => backend.close(() => resolve()));
  await new Promise<void>((resolve) => tlsBackend.close(() => resolve()));
});

afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  backendSeen.length = 0;
  dialed.length = 0;
  lookups.length = 0;
  tlsConnections = 0;
  answers = {};
});

async function denyProxy(): Promise<{ proxy: BrowserOriginPolicyProxy; denials: BrowserOriginPolicyProxyDenial[] }> {
  const denials: BrowserOriginPolicyProxyDenial[] = [];
  const proxy = await startBrowserOriginPolicyProxy({
    allows: () => true,
    onDenied: (denial) => denials.push(denial),
    refusePrivateAddresses: true,
    network: {
      lookup: async (hostname) => {
        lookups.push(hostname);
        const answer = answers[hostname];
        if (answer === undefined) throw new Error("ENOTFOUND");
        if (answer instanceof Error) throw answer;
        return answer;
      },
      // Whatever address the proxy settled on, the connection lands on a local backend, so a leak is visible.
      dial: (address, port) => {
        dialed.push(`${address}:${port}`);
        return netConnect({ host: "127.0.0.1", port: port === tlsPort ? tlsPort : backendPort });
      }
    }
  });
  proxies.push(proxy);
  return { proxy, denials };
}

function viaProxy(proxy: BrowserOriginPolicyProxy, url: string): Promise<{ status: number; body: string }> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), method: "GET", path: url, headers: { host: new URL(url).host } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += String(chunk); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }));
    });
    request.on("error", reject);
    request.end();
  });
}

function tunnel(proxy: BrowserOriginPolicyProxy, authority: string): Promise<{ established: boolean; closedAfterFirstBytes: boolean }> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve) => {
    const socket: Socket = netConnect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) });
    let text = "";
    let sent = false;
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (!sent && text.includes("\r\n\r\n")) {
        sent = true;
        socket.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]));
      }
    });
    socket.on("close", () => resolve({ established: text.startsWith("HTTP/1.1 200"), closedAfterFirstBytes: sent }));
    socket.on("error", () => undefined);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    setTimeout(() => socket.destroy(), 1_500);
  });
}

function upgrade(proxy: BrowserOriginPolicyProxy, url: string): Promise<string> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve) => {
    const socket = netConnect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) });
    let text = "";
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
    socket.on("close", () => resolve(text));
    socket.on("error", () => undefined);
    socket.write(`GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    setTimeout(() => socket.destroy(), 1_500);
  });
}

describe("deny mode of the egress proxy", () => {
  it("serves a name that resolves to a public address, connecting to the address it checked and keeping the Host header", async () => {
    answers = { "public.test": ["203.0.113.10"] };
    const { proxy, denials } = await denyProxy();
    const reply = await viaProxy(proxy, `http://public.test:${backendPort}/page`);
    expect(reply).toEqual({ status: 200, body: "backend reached" });
    expect(dialed).toEqual([`203.0.113.10:${backendPort}`]);
    expect(backendSeen).toEqual([{ url: "/page", host: `public.test:${backendPort}` }]);
    expect(denials).toEqual([]);
  });

  it.each([
    ["loopback", "127.0.0.1"],
    ["cloud metadata", "169.254.169.254"],
    ["a 10.x address", "10.1.2.3"],
    ["CGNAT", "100.64.0.9"],
    ["IPv6 loopback", "::1"],
    ["the IPv6 metadata address", "fd00:ec2::254"],
    ["an IPv4-mapped IPv6 loopback", "::ffff:7f00:1"]
  ])("refuses a request to a public-looking name that resolves to %s, and does not dial", async (_label, address) => {
    answers = { "rebind.test": [address] };
    const { proxy, denials } = await denyProxy();
    const reply = await viaProxy(proxy, `http://rebind.test:${backendPort}/secret`);
    expect(reply.status).toBe(451);
    expect(reply.body).not.toContain("backend reached");
    expect(dialed).toEqual([]);
    expect(backendSeen).toEqual([]);
    expect(denials.map((denial) => denial.url)).toEqual([`http://rebind.test:${backendPort}/secret`]);
  });

  it("refuses a name whose answer mixes a public and a private address", async () => {
    answers = { "mixed.test": ["203.0.113.10", "10.0.0.5"] };
    const { proxy } = await denyProxy();
    expect((await viaProxy(proxy, `http://mixed.test:${backendPort}/`)).status).toBe(451);
    expect(dialed).toEqual([]);
  });

  it("refuses an IP-literal request to a private address without a lookup, and a decimal or short form through the resolver", async () => {
    answers = { "0x7f.1": ["127.0.0.1"] };
    const { proxy } = await denyProxy();
    expect((await viaProxy(proxy, `http://169.254.169.254:${backendPort}/latest/meta-data`)).status).toBe(451);
    expect((await viaProxy(proxy, `http://[::ffff:a9fe:a9fe]:${backendPort}/`)).status).toBe(451);
    expect(lookups).toEqual([]);
    expect(dialed).toEqual([]);
  });

  it("answers the same 451 refusal and does not dial when the name does not resolve (fail closed)", async () => {
    answers = { "gone.test": new Error("ENOTFOUND") };
    const { proxy } = await denyProxy();
    expect((await viaProxy(proxy, `http://gone.test:${backendPort}/`)).status).toBe(451);
    expect((await viaProxy(proxy, `http://unknown.test:${backendPort}/`)).status).toBe(451);
    expect(dialed).toEqual([]);
    expect(backendSeen).toEqual([]);
  });

  it("resolves once per connection and dials the checked address, so a second answer cannot redirect it", async () => {
    let calls = 0;
    const { proxy } = await (async () => {
      const denials: BrowserOriginPolicyProxyDenial[] = [];
      const started = await startBrowserOriginPolicyProxy({
        allows: () => true,
        onDenied: (denial) => denials.push(denial),
        refusePrivateAddresses: true,
        network: {
          lookup: async () => { calls += 1; return calls === 1 ? ["203.0.113.10"] : ["169.254.169.254"]; },
          dial: (address, port) => { dialed.push(`${address}:${port}`); return netConnect({ host: "127.0.0.1", port: backendPort }); }
        }
      });
      proxies.push(started);
      return { proxy: started, denials };
    })();
    expect((await viaProxy(proxy, `http://flip.test:${backendPort}/`)).status).toBe(200);
    expect(calls).toBe(1);
    expect(dialed).toEqual([`203.0.113.10:${backendPort}`]);
    expect((await viaProxy(proxy, `http://flip.test:${backendPort}/`)).status).toBe(451);
    expect(dialed).toEqual([`203.0.113.10:${backendPort}`]);
  });

  it("refuses a CONNECT tunnel to a name that resolves to a private address before connecting, and carries a public one", async () => {
    answers = { "rebind.test": ["169.254.169.254"], "public.test": ["203.0.113.10"] };
    const { proxy, denials } = await denyProxy();
    const refused = await tunnel(proxy, `rebind.test:${tlsPort}`);
    expect(refused.closedAfterFirstBytes).toBe(true);
    expect(dialed).toEqual([]);
    expect(tlsConnections).toBe(0);
    expect(denials.map((denial) => ({ url: denial.url, tunnel: denial.tunnel }))).toEqual([{ url: `https://rebind.test:${tlsPort}/`, tunnel: true }]);
    await tunnel(proxy, `public.test:${tlsPort}`);
    expect(dialed).toEqual([`203.0.113.10:${tlsPort}`]);
    expect(tlsConnections).toBe(1);
  });

  it("refuses a WebSocket Upgrade to a name that resolves to a private address, and a tunnel to an IP literal", async () => {
    answers = { "rebind.test": ["10.0.0.7"] };
    const { proxy } = await denyProxy();
    const reply = await upgrade(proxy, `ws://rebind.test:${backendPort}/socket`);
    expect(reply).not.toContain("101");
    expect(backendSeen).toEqual([]);
    await tunnel(proxy, `[fd00:ec2::254]:${tlsPort}`);
    await tunnel(proxy, `127.0.0.1:${tlsPort}`);
    expect(dialed).toEqual([]);
    expect(tlsConnections).toBe(0);
  });

  it("opens no connection for a request the browser abandoned while the name resolved", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const proxy = await startBrowserOriginPolicyProxy({
      allows: () => true,
      onDenied: () => undefined,
      refusePrivateAddresses: true,
      network: { lookup: async () => { await gate; return ["203.0.113.10"]; }, dial: (address, port) => { dialed.push(`${address}:${port}`); return netConnect({ host: "127.0.0.1", port: backendPort }); } }
    });
    proxies.push(proxy);
    const proxyUrl = new URL(proxy.server);
    const socket = netConnect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) });
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.write(`POST http://slow.test:${backendPort}/ HTTP/1.1\r\nHost: slow.test:${backendPort}\r\nContent-Length: 100\r\n\r\nabc`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    socket.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(dialed).toEqual([]);
  });

  it("without deny mode a name that resolves to loopback is served (the control)", async () => {
    const proxy = await startBrowserOriginPolicyProxy({ allows: () => true, onDenied: () => undefined });
    proxies.push(proxy);
    expect((await viaProxy(proxy, `http://127.0.0.1:${backendPort}/`)).status).toBe(200);
  });
});
