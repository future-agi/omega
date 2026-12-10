// Round 2, live Chromium: a refused top-level document is never reported as a successful open, whether the page
// started the navigation itself or a redirect hop resolves to a private address. Names resolve through a local table
// and every connection lands on one fixture that records the Host of each request, so a leak shows as a hit.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, isIP, type AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runsOnBrowserEngine } from "../test/browser-engines.js";
import { createOmegaPlaywrightBrowserToolsProvider, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

let fixture: Server;
let port = 0;
const hits: string[] = [];
const PRIVATE_NAMES = new Set(["priv.test"]);
const NAMES = ["ok.test", "bad.test", "priv.test"];
const network = {
  lookup: async (hostname: string): Promise<readonly string[]> => {
    const literal = hostname.replace(/^\[|\]$/gu, "");
    if (isIP(literal) !== 0) return [literal];
    if (PRIVATE_NAMES.has(hostname)) return ["10.0.0.5"];
    if (NAMES.includes(hostname)) return ["203.0.113.10"];
    throw new Error("ENOTFOUND");
  },
  dial: (_address: string, onPort: number) => netConnect({ host: "127.0.0.1", port: onPort })
};
const origin = (host: string): string => `http://${host}:${port}`;
const hitFor = (host: string): boolean => hits.some((hit) => hit.split(" ")[1] === `${host}:${port}`);

beforeAll(async () => {
  fixture = createServer((request: IncomingMessage, response) => {
    hits.push(`${request.method} ${request.headers.host ?? ""} ${request.url ?? "/"}`);
    const url = new URL(request.url ?? "/", "http://fixture");
    if (url.pathname === "/hop") {
      response.writeHead(302, { location: url.searchParams.get("to") ?? "/" });
      response.end();
      return;
    }
    if (url.pathname === "/replace") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><head><title>First page</title><script>location.replace(${JSON.stringify(url.searchParams.get("to") ?? "/")});</script></head><body><p>FIRST-PAGE-TEXT</p></body>`);
      return;
    }
    if (url.pathname === "/frame-page") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><title>Frame page</title><p>frame page</p><iframe src="${url.searchParams.get("src") ?? "/"}"></iframe>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Landed</title><p>LANDED-TEXT</p>");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  port = (fixture.address() as AddressInfo).port;
});

afterAll(async () => {
  fixture.closeAllConnections();
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
});

function provider(options: Record<string, unknown>): OmegaPlaywrightBrowserToolsProvider {
  return createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, refusePrivateAddresses: true, egressNetwork: network, ...options });
}

const chromium = runsOnBrowserEngine("chromium");

describe("a refused top-level document is not a successful open (chromium, launched)", () => {
  it.runIf(chromium)("a page that replaces its own location with a refused origin before domcontentloaded fails the open", async () => {
    hits.length = 0;
    const p = provider({ allowedOrigins: [origin("ok.test")] });
    try {
      const target = encodeURIComponent(`${origin("bad.test")}/landed`);
      await expect(p.open({ url: `${origin("ok.test")}/replace?to=${target}` })).rejects.toMatchObject({
        name: "BrowserOriginPolicyError",
        denial: { code: "browser_origin_not_allowed", targetOrigin: origin("bad.test") }
      });
      expect(hitFor("bad.test")).toBe(false);
    } finally {
      await p.close();
    }
  }, 90_000);

  it.runIf(chromium)("a redirect hop to an allowed name that resolves to a private address fails the open and reaches nothing", async () => {
    hits.length = 0;
    const p = provider({ allowedOrigins: [origin("ok.test"), origin("priv.test")] });
    try {
      const target = encodeURIComponent(`${origin("priv.test")}/landed`);
      await expect(p.open({ url: `${origin("ok.test")}/hop?to=${target}` })).rejects.toMatchObject({ name: "BrowserOriginPolicyError" });
      expect(hitFor("priv.test")).toBe(false);
    } finally {
      await p.close();
    }
  }, 90_000);

  it.runIf(chromium)("a redirect hop to a refused origin fails the open", async () => {
    hits.length = 0;
    const p = provider({ allowedOrigins: [origin("ok.test")] });
    try {
      const target = encodeURIComponent(`${origin("bad.test")}/landed`);
      await expect(p.open({ url: `${origin("ok.test")}/hop?to=${target}` })).rejects.toMatchObject({ name: "BrowserOriginPolicyError" });
      expect(hitFor("bad.test")).toBe(false);
    } finally {
      await p.close();
    }
  }, 90_000);

  it.runIf(chromium)("an allowed page that embeds a refused frame opens, reloads and navigates, and the refusal stays evidence", async () => {
    hits.length = 0;
    const p = provider({ allowedOrigins: [origin("ok.test")] });
    try {
      const url = `${origin("ok.test")}/frame-page?src=${encodeURIComponent(`${origin("bad.test")}/landed`)}`;
      // The tab exists before the open, so the frame's refusal is a same-tab one.
      await p.listTabs();
      await expect(p.open({ url })).resolves.toMatchObject({ title: "Frame page" });
      await expect(p.navigate({ direction: "reload" })).resolves.toMatchObject({ title: "Frame page" });
      await expect(p.navigateActiveTab(`${url}&again=1`)).resolves.toBeDefined();
      await expect(p.tabReload()).resolves.toBeDefined();
      expect(hitFor("bad.test")).toBe(false);
    } finally {
      await p.close();
    }
  }, 120_000);
});
