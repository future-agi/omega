// Deny mode of the egress proxy, the cases a shared deployment needs: the machine's own addresses, the cloud-internal
// addresses and names, one refusal answer for a private and an unresolvable name, and the checked IP address that
// reaches the caller's or the environment's proxy. Names resolve through a local table and dial through a local map;
// nothing leaves 127.0.0.1.
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { networkInterfaces } from "node:os";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { startBrowserOriginPolicyProxy, type BrowserEgressNetwork, type BrowserOriginPolicyProxy } from "./origin-policy-proxy.js";
import { INVALID_ADDRESS_RANGE_MESSAGE } from "./private-address.js";
import { isPrivateAddress } from "./private-address.js";

let backend: Server;
let backendPort = 0;
const backendSeen: string[] = [];
const proxies: BrowserOriginPolicyProxy[] = [];
const dialed: string[] = [];
const lookups: string[] = [];
const closers: Array<() => Promise<void>> = [];
let answers: Record<string, string[] | Error> = {};

beforeAll(async () => {
  backend = createServer((request, response) => {
    backendSeen.push(request.url ?? "");
    response.end("backend reached");
  });
  backend.on("upgrade", (request, socket) => {
    backendSeen.push(`UPGRADE ${request.url ?? ""}`);
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  backendPort = await new Promise((resolve) => backend.listen(0, "127.0.0.1", () => resolve((backend.address() as AddressInfo).port)));
});

afterAll(async () => {
  backend.closeAllConnections();
  await new Promise<void>((resolve) => backend.close(() => resolve()));
});

afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  for (const closer of closers.splice(0)) await closer();
  backendSeen.length = 0;
  dialed.length = 0;
  lookups.length = 0;
  answers = {};
});

async function denyProxy(
  extra: Partial<BrowserEgressNetwork> = {},
  options: Partial<Parameters<typeof startBrowserOriginPolicyProxy>[0]> = {}
): Promise<BrowserOriginPolicyProxy> {
  const proxy = await startBrowserOriginPolicyProxy({
    allows: () => true,
    onDenied: () => undefined,
    refusePrivateAddresses: true,
    network: {
      lookup: async (hostname) => {
        lookups.push(hostname);
        const answer = answers[hostname];
        if (answer === undefined) throw new Error("ENOTFOUND");
        if (answer instanceof Error) throw answer;
        return answer;
      },
      dial: (address, port) => {
        dialed.push(`${address}:${port}`);
        return netConnect({ host: "127.0.0.1", port: backendPort });
      },
      ...extra
    },
    ...options
  });
  proxies.push(proxy);
  return proxy;
}

function viaProxy(proxy: BrowserOriginPolicyProxy, url: string): Promise<{ status: number; body: string; headers: IncomingMessage["headers"] }> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: proxyUrl.hostname, port: Number(proxyUrl.port), method: "GET", path: url, headers: { host: new URL(url).host } }, (response) => {
      let text = "";
      response.on("data", (chunk) => { text += String(chunk); });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text, headers: response.headers }));
    });
    request.on("error", reject);
    request.end();
  });
}

function rawExchange(proxy: BrowserOriginPolicyProxy, head: string, afterEstablished?: Buffer): Promise<string> {
  const proxyUrl = new URL(proxy.server);
  return new Promise((resolve) => {
    const socket: Socket = netConnect({ host: proxyUrl.hostname, port: Number(proxyUrl.port) });
    let text = "";
    let sent = false;
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (afterEstablished !== undefined && !sent && text.includes("\r\n\r\n")) {
        sent = true;
        socket.write(afterEstablished);
      }
    });
    socket.on("close", () => resolve(text));
    socket.on("error", () => undefined);
    socket.write(head);
    setTimeout(() => socket.destroy(), 1_500);
  });
}

const tunnel = (proxy: BrowserOriginPolicyProxy, authority: string): Promise<string> =>
  rawExchange(proxy, `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`, Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]));

const upgrade = (proxy: BrowserOriginPolicyProxy, url: string): Promise<string> =>
  rawExchange(proxy, `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: x\r\nSec-WebSocket-Version: 13\r\n\r\n`);

describe("the machine's own addresses in deny mode", () => {
  it("refuses a name that resolves to an address of a local interface, and the literal, mapped and bracketed forms of it", async () => {
    // 198.51.100.7 and 2001:db8::7 are documentation addresses a deployment could hold as global interface addresses.
    const proxy = await denyProxy({ localAddresses: () => ["198.51.100.7", "2001:db8::7"] });
    answers = { "self4.test": ["198.51.100.7"], "self6.test": ["2001:db8::7"], "selfmapped.test": ["::ffff:198.51.100.7"], "other.test": ["198.51.100.8"] };
    for (const url of [
      `http://self4.test:${backendPort}/`,
      `http://self6.test:${backendPort}/`,
      `http://selfmapped.test:${backendPort}/`,
      `http://198.51.100.7:${backendPort}/`,
      `http://[2001:db8::7]:${backendPort}/`,
      `http://[2001:0db8:0:0:0:0:0:7]:${backendPort}/`
    ]) {
      expect((await viaProxy(proxy, url)).status, url).toBe(451);
    }
    expect(dialed).toEqual([]);
    expect(backendSeen).toEqual([]);
    expect((await viaProxy(proxy, `http://other.test:${backendPort}/`)).status).toBe(200);
    expect(dialed).toEqual([`198.51.100.8:${backendPort}`]);
  });

  it("refuses the NAT64 and 6to4 forms of a local interface address", async () => {
    const proxy = await denyProxy({ localAddresses: () => ["93.184.216.34"] });
    for (const host of ["[64:ff9b::5db8:d822]", "[2002:5db8:d822::]", "[::ffff:5db8:d822]"]) {
      expect((await viaProxy(proxy, `http://${host}:${backendPort}/`)).status, host).toBe(451);
    }
    expect(dialed).toEqual([]);
  });

  it("refuses to start when the first read of the machine's addresses fails, with a fixed error naming refusePrivateAddresses", async () => {
    let calls = 0;
    await expect(denyProxy({ localAddresses: () => { calls += 1; throw new Error("EACCES /secret/path"); } })).rejects.toEqual(
      new Error("refusePrivateAddresses could not read this machine's network interfaces, so the egress proxy did not start.")
    );
    expect(calls).toBe(1);
  });

  it("keeps the last good set when a later refresh fails, and never empties it", async () => {
    let calls = 0;
    const proxy = await denyProxy({
      localAddresses: () => { calls += 1; if (calls === 1) return ["198.51.100.7"]; throw new Error("no interfaces"); },
      localAddressRefreshMs: 20
    });
    for (let round = 0; round < 3; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect((await viaProxy(proxy, `http://198.51.100.7:${backendPort}/`)).status, `round ${round}`).toBe(451);
    }
    expect(calls).toBeGreaterThan(1);
    expect(dialed).toEqual([]);
  });

  it("refuses a tunnel and an Upgrade to a local interface address before connecting", async () => {
    const proxy = await denyProxy({ localAddresses: () => ["198.51.100.7"] });
    answers = { "self4.test": ["198.51.100.7"] };
    await tunnel(proxy, `self4.test:${backendPort}`);
    await tunnel(proxy, `198.51.100.7:${backendPort}`);
    expect(await upgrade(proxy, `ws://self4.test:${backendPort}/socket`)).not.toContain("101");
    expect(dialed).toEqual([]);
    expect(backendSeen).toEqual([]);
  });

  it("reads the interfaces again after the refresh interval, so an address the machine gains is refused", async () => {
    let current: string[] = [];
    const proxy = await denyProxy({ localAddresses: () => current, localAddressRefreshMs: 50 });
    answers = { "later.test": ["198.51.100.9"] };
    expect((await viaProxy(proxy, `http://later.test:${backendPort}/`)).status).toBe(200);
    current = ["198.51.100.9"];
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await viaProxy(proxy, `http://later.test:${backendPort}/`)).status).toBe(451);
    expect(dialed).toEqual([`198.51.100.9:${backendPort}`]);
  });

  it("takes the snapshot when the proxy starts, from the machine's own interfaces", async () => {
    let reads = 0;
    const proxy = await denyProxy({ localAddresses: () => { reads += 1; return ["198.51.100.7"]; } });
    expect(reads).toBeGreaterThanOrEqual(1);
    expect(proxy.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
  });

  it("with no seam, refuses every address os.networkInterfaces() reports, global ones included", async () => {
    const proxy = await denyProxy({ localAddresses: undefined });
    const own = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address.split("%")[0]!));
    expect(own.length).toBeGreaterThan(0);
    for (const address of own) {
      const host = address.includes(":") ? `[${address}]` : address;
      expect((await viaProxy(proxy, `http://${host}:${backendPort}/`)).status, address).toBe(451);
    }
    expect(dialed).toEqual([]);
    expect(backendSeen).toEqual([]);
  });
});

describe("cloud-internal addresses and names in deny mode", () => {
  it.each(["168.63.129.16", "169.254.0.1", "169.254.169.254", "169.254.255.254", "::ffff:168.63.129.16", "64:ff9b::a83f:8110"])("treats %s as not public", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(["168.63.129.15", "168.63.129.17", "168.63.128.16", "169.253.255.255"])("treats the neighbour %s as public", (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });

  it("refuses a request to 168.63.129.16 and to a link-local address, by literal and by resolved name, without dialing", async () => {
    const proxy = await denyProxy({ localAddresses: () => [] });
    answers = { "wire.test": ["168.63.129.16"], "ll.test": ["169.254.7.7"] };
    for (const url of [`http://168.63.129.16:${backendPort}/`, `http://169.254.7.7:${backendPort}/`, `http://wire.test:${backendPort}/`, `http://ll.test:${backendPort}/`]) {
      expect((await viaProxy(proxy, url)).status, url).toBe(451);
    }
    expect(dialed).toEqual([]);
  });

  it.each(["metadata.google.internal", "metadata", "METADATA.Google.Internal", "metadata.google.internal.", "metadata.", "metadata.goog", "METADATA.GOOG.", "instance-data", "Instance-Data", "instance-data."])("refuses the name %s without a lookup, as a request, a tunnel and an Upgrade", async (name) => {
    const proxy = await denyProxy({ localAddresses: () => [] });
    // Even a table that answers with a public address must not be asked.
    answers = Object.fromEntries(
      ["metadata.google.internal", "metadata", "metadata.google.internal.", "metadata.", "metadata.goog", "metadata.goog.", "instance-data", "instance-data.", name, name.toLowerCase()].map((key) => [key, ["203.0.113.10"]])
    );
    expect((await viaProxy(proxy, `http://${name}:${backendPort}/computeMetadata/v1/`)).status).toBe(451);
    await tunnel(proxy, `${name}:${backendPort}`);
    expect(await upgrade(proxy, `ws://${name}:${backendPort}/socket`)).not.toContain("101");
    expect(lookups).toEqual([]);
    expect(dialed).toEqual([]);
    expect(backendSeen).toEqual([]);
  });

  it("still resolves and serves a name that only contains the word metadata", async () => {
    const proxy = await denyProxy({ localAddresses: () => [] });
    answers = { "metadata.example.test": ["203.0.113.10"] };
    expect((await viaProxy(proxy, `http://metadata.example.test:${backendPort}/`)).status).toBe(200);
    expect(lookups).toEqual(["metadata.example.test"]);
  });
});

describe("one refusal for a private and an unresolvable name", () => {
  it("answers the same status, headers and body for a name that resolves privately, one that does not resolve, and a resolver that fails", async () => {
    const proxy = await denyProxy({ localAddresses: () => [] });
    answers = { "private.test": ["10.0.0.9"], "failing.test": new Error("SERVFAIL") };
    const replies = [];
    for (const name of ["private.test", "gone.test", "failing.test"]) replies.push(await viaProxy(proxy, `http://${name}:${backendPort}/`));
    const { date: _date, ...first } = replies[0]!.headers;
    for (const reply of replies) {
      const { date: _ignored, ...headers } = reply.headers;
      expect(reply.status).toBe(451);
      expect(reply.body).toBe(replies[0]!.body);
      expect(headers).toEqual(first);
    }
    expect(dialed).toEqual([]);
  });

  it("closes a tunnel the same way for a private and an unresolvable name, and refuses an Upgrade the same way", async () => {
    const proxy = await denyProxy({ localAddresses: () => [] });
    answers = { "private.test": ["10.0.0.9"] };
    expect(await tunnel(proxy, `private.test:${backendPort}`)).toBe(await tunnel(proxy, `gone.test:${backendPort}`));
    expect(await upgrade(proxy, `ws://private.test:${backendPort}/s`)).toBe(await upgrade(proxy, `ws://gone.test:${backendPort}/s`));
  });
});

/** A local stand-in for the caller's or the environment's proxy: records the request line it is sent and forwards nothing. */
async function upstreamProxy(): Promise<{ server: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    request.resume();
    response.end("via upstream");
  });
  server.on("connect", (request: IncomingMessage, socket: Socket) => {
    seen.push(`CONNECT ${request.url}`);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

describe("the checked address reaches the caller's proxy and the environment's proxy", () => {
  it.each(["upstream", "environment"] as const)("sends the IP literal, not the name, in a CONNECT, an absolute-form request and an Upgrade (%s)", async (route) => {
    const upstream = await upstreamProxy();
    answers = { "public.test": ["203.0.113.10"], "public6.test": ["2001:4860:4860::8888"] };
    const via = route === "upstream" ? { upstream: { server: upstream.server } } : { environment: { http: { server: upstream.server }, https: { server: upstream.server } } };
    const proxy = await denyProxy({ localAddresses: () => [] }, via);
    expect((await viaProxy(proxy, `http://public.test:${backendPort}/page?q=1`)).body).toBe("via upstream");
    await tunnel(proxy, `public.test:${backendPort}`);
    await upgrade(proxy, `ws://public.test:${backendPort}/socket`);
    await viaProxy(proxy, `http://public6.test:${backendPort}/v6`);
    await tunnel(proxy, `public6.test:${backendPort}`);
    expect(upstream.seen).toEqual([
      `GET http://203.0.113.10:${backendPort}/page?q=1`,
      `CONNECT 203.0.113.10:${backendPort}`,
      `CONNECT 203.0.113.10:${backendPort}`,
      `GET http://[2001:4860:4860::8888]:${backendPort}/v6`,
      `CONNECT [2001:4860:4860::8888]:${backendPort}`
    ]);
    expect(dialed).toEqual([]);
    expect(lookups).toEqual(["public.test", "public.test", "public.test", "public6.test", "public6.test"]);
  });

  it("does not send a name that resolves privately to the proxy at all", async () => {
    const upstream = await upstreamProxy();
    answers = { "private.test": ["10.0.0.9"] };
    const proxy = await denyProxy({ localAddresses: () => [] }, { upstream: { server: upstream.server } });
    expect((await viaProxy(proxy, `http://private.test:${backendPort}/`)).status).toBe(451);
    await tunnel(proxy, `private.test:${backendPort}`);
    await upgrade(proxy, `ws://private.test:${backendPort}/s`);
    expect(upstream.seen).toEqual([]);
  });
});

describe("the snapshot of the machine's addresses ages on a monotonic clock", () => {
  it("refreshes after the interval when the wall clock steps backward, and not before", async () => {
    let reads = 0;
    let monotonic = 1_000;
    const wall = vi.spyOn(Date, "now");
    try {
      const proxy = await denyProxy({ localAddresses: () => { reads += 1; return ["198.51.100.7"]; }, monotonicNowMs: () => monotonic });
      const afterStart = reads;
      wall.mockReturnValue(0);
      monotonic += 59_000;
      await viaProxy(proxy, `http://198.51.100.7:${backendPort}/`);
      expect(reads).toBe(afterStart);
      wall.mockReturnValue(-86_400_000);
      monotonic += 2_000;
      await viaProxy(proxy, `http://198.51.100.7:${backendPort}/`);
      expect(reads).toBe(afterStart + 1);
    } finally {
      wall.mockRestore();
    }
  });
});

describe("refuseAddressRanges", () => {
  const start = (ranges: string[]): Promise<BrowserOriginPolicyProxy> => denyProxy({ localAddresses: () => [] }, { refuseAddressRanges: ranges });

  it("refuses an address inside a listed IPv4 range and one inside a listed IPv6 range, by name and by literal, and carries one outside", async () => {
    const proxy = await start(["198.51.100.0/24", "2001:db8:abcd::/48"]);
    answers = { "vip4.test": ["198.51.100.77"], "vip6.test": ["2001:db8:abcd:1::5"], "mapped.test": ["::ffff:198.51.100.9"], "out4.test": ["198.51.101.1"], "out6.test": ["2001:db8:abce::1"] };
    for (const url of [
      `http://vip4.test:${backendPort}/`, `http://vip6.test:${backendPort}/`, `http://mapped.test:${backendPort}/`,
      `http://198.51.100.1:${backendPort}/`, `http://[2001:db8:abcd:ffff::1]:${backendPort}/`, `http://[::ffff:198.51.100.200]:${backendPort}/`
    ]) {
      expect((await viaProxy(proxy, url)).status, url).toBe(451);
    }
    expect(dialed).toEqual([]);
    expect((await viaProxy(proxy, `http://out4.test:${backendPort}/`)).status).toBe(200);
    expect((await viaProxy(proxy, `http://out6.test:${backendPort}/`)).status).toBe(200);
    expect(dialed).toEqual([`198.51.101.1:${backendPort}`, `2001:db8:abce::1:${backendPort}`]);
  });

  it("refuses a listed range on a tunnel and an Upgrade, and a NAT64 form of a listed IPv4 address", async () => {
    const proxy = await start(["198.51.100.0/24"]);
    answers = { "vip4.test": ["198.51.100.77"], "nat.test": ["64:ff9b::c633:644d"] };
    await tunnel(proxy, `vip4.test:${backendPort}`);
    await tunnel(proxy, `198.51.100.5:${backendPort}`);
    expect(await upgrade(proxy, `ws://vip4.test:${backendPort}/socket`)).not.toContain("101");
    expect((await viaProxy(proxy, `http://nat.test:${backendPort}/`)).status).toBe(451);
    expect(dialed).toEqual([]);
    expect(backendSeen).toEqual([]);
  });

  it("honours the prefix length exactly", async () => {
    const proxy = await start(["203.0.113.128/25"]);
    answers = { "low.test": ["203.0.113.127"], "high.test": ["203.0.113.128"] };
    expect((await viaProxy(proxy, `http://low.test:${backendPort}/`)).status).toBe(200);
    expect((await viaProxy(proxy, `http://high.test:${backendPort}/`)).status).toBe(451);
  });

  it.each(["", "not-a-range", "10.0.0.0", "10.0.0.0/33", "2001:db8::/129", "10.0.0/8", "10.0.0.256/8", "example.com/24", "10.0.0.0/-1", "fe80::1%eth0/10"])("throws a fixed error for the entry %j", async (entry) => {
    await expect(start([entry])).rejects.toEqual(new Error(INVALID_ADDRESS_RANGE_MESSAGE));
  });

  it("throws the fixed error when the option is not a list of strings", async () => {
    await expect(denyProxy({ localAddresses: () => [] }, { refuseAddressRanges: "198.51.100.0/24" as unknown as string[] })).rejects.toEqual(new Error(INVALID_ADDRESS_RANGE_MESSAGE));
    await expect(denyProxy({ localAddresses: () => [] }, { refuseAddressRanges: [7 as unknown as string] })).rejects.toEqual(new Error(INVALID_ADDRESS_RANGE_MESSAGE));
  });

  it("changes nothing when the list is empty or absent", async () => {
    answers = { "pub.test": ["198.51.100.77"] };
    expect((await viaProxy(await start([]), `http://pub.test:${backendPort}/`)).status).toBe(200);
  });
});
