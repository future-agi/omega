// Deny mode with no `localAddresses` seam reads `os.networkInterfaces()`. Here that call is replaced by a machine with
// one global IPv4 address (a documentation address, so it is public unicast to `isPrivateAddress`), and the proxy must
// refuse it as its own: the address-of-this-machine check, not the private-range check, is what stops it.
import { request as httpRequest } from "node:http";
import { connect as netConnect } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

const interfaces = vi.hoisted(() => ({ read: (): unknown => ({}) }));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, default: { ...actual, networkInterfaces: () => interfaces.read() }, networkInterfaces: () => interfaces.read() };
});

import { startBrowserOriginPolicyProxy, type BrowserOriginPolicyProxy } from "./origin-policy-proxy.js";
import { isPrivateAddress } from "./private-address.js";

const dialed: string[] = [];
const proxies: BrowserOriginPolicyProxy[] = [];

afterEach(async () => {
  await Promise.all(proxies.splice(0).map((proxy) => proxy.close()));
  dialed.length = 0;
});

async function start(): Promise<BrowserOriginPolicyProxy> {
  const proxy = await startBrowserOriginPolicyProxy({
    allows: () => true,
    onDenied: () => undefined,
    refusePrivateAddresses: true,
    network: {
      lookup: async (host) => (host === "own.test" ? ["198.51.100.7"] : host === "other.test" ? ["198.51.100.8"] : []),
      dial: (address, port) => { dialed.push(`${address}:${port}`); return netConnect({ host: "127.0.0.1", port: 9 }); }
    }
  });
  proxies.push(proxy);
  return proxy;
}

function status(proxy: BrowserOriginPolicyProxy, url: string): Promise<number> {
  const target = new URL(proxy.server);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ host: target.hostname, port: Number(target.port), path: url, headers: { host: new URL(url).host } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

describe("deny mode reads the machine's addresses from os.networkInterfaces()", () => {
  it("refuses a global address the mocked interface list reports, by name and by literal, and not a neighbour", async () => {
    expect(isPrivateAddress("198.51.100.7")).toBe(false);
    interfaces.read = () => ({ eth0: [{ address: "198.51.100.7", family: "IPv4", internal: false }] });
    const proxy = await start();
    expect(await status(proxy, "http://own.test:80/")).toBe(451);
    expect(await status(proxy, "http://198.51.100.7:80/")).toBe(451);
    expect(dialed).toEqual([]);
    await status(proxy, "http://other.test:80/").catch(() => 0);
    expect(dialed).toEqual(["198.51.100.8:80"]);
  });

  it("refuses to start when os.networkInterfaces() throws on the first read", async () => {
    interfaces.read = () => { throw new Error("uv_interface_addresses returned an error"); };
    await expect(start()).rejects.toThrow("refusePrivateAddresses could not read this machine's network interfaces");
  });
});
