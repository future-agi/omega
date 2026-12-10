// allowedOrigins and redirect hops, on Chromium and Firefox (WebKit refuses allowedOrigins, see
// origin-policy-webrtc-live.test.ts) (F-L12-28; the audit's probes p9 and v28 as
// one case per property). Every case starts on the allowed origin; the other origin's servers record every request,
// WebSocket upgrade and TCP connection, and the property is that they record none. The 307/308/303 cases show the
// browser's own redirect semantics are kept between allowed URLs. The next blocks put a proxy of the caller's
// behind the boundary: it carries the allowed requests and receives nothing else, neither a refused hop nor a
// request the browser makes by itself, and a proxy setting the boundary cannot forward through throws instead of
// being dropped. The last block stops the egress proxies with a browser that dies. Loopback servers only, started
// here; the caller's proxy forwards only to them.
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";

import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ALLOWED_ORIGIN_ENGINES, runsOnBrowserEngine } from "../test/browser-engines.js";
import { createOmegaPlaywrightBrowserToolsProvider, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

let allowed: Server;
let other: Server;
let otherTls: NetServer;
let allowedOrigin = "";
let otherOrigin = "";
let otherHttpsOrigin = "";
const otherHits: string[] = [];
const allowedHits: string[] = [];
// How long a test keeps a browser open so that the requests it makes by itself are sent: Chromium sent its
// network-time, Google account and preconnect requests within 3 s of a launch in every measured run.
const BROWSER_OWN_REQUESTS_MS = 3_000;

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(server: Server | NetServer): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function page(title: string, body: string): string {
  return `<!doctype html><title>${title}</title><link rel="icon" href="data:,"><p id="s">pending</p>${body}`;
}

beforeAll(async () => {
  other = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      otherHits.push(`${request.method} ${request.url ?? "/"}${body.length > 0 ? ` body=${body}` : ""}`);
      response.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" });
      response.end("<!doctype html><title>Other origin</title><p>other origin reached</p>");
    });
  });
  other.on("upgrade", (request, socket) => {
    otherHits.push(`UPGRADE ${request.url ?? "/"}`);
    socket.destroy();
  });
  otherOrigin = `http://127.0.0.1:${await listen(other)}`;
  // Stands in for an https origin: any TCP connection to it counts as reaching it.
  otherTls = createNetServer((socket) => {
    otherHits.push("TLS connection");
    socket.destroy();
  });
  otherHttpsOrigin = `https://127.0.0.1:${await listen(otherTls)}`;
  allowed = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const url = request.url ?? "/";
      allowedHits.push(`${request.method} ${url.split("?")[0]}${body.length > 0 ? ` body=${body}` : ""}`);
      const q = url.includes("?") ? url.slice(url.indexOf("?")) : "";
      const redirect = (status: number, to: string): void => {
        response.writeHead(status, { location: to, "access-control-allow-origin": "*" });
        response.end();
      };
      const html = (title: string, inner: string): void => {
        response.writeHead(200, { "content-type": "text/html" });
        response.end(page(title, inner));
      };
      const route = url.split("?")[0];
      switch (route) {
        case "/redirect-doc": return redirect(302, `${otherOrigin}/doc-target${q}`);
        case "/chain-1": return redirect(302, `${allowedOrigin}/chain-2${q}`);
        case "/chain-2": return redirect(302, `${otherOrigin}/chain-target${q}`);
        case "/redirect-https": return redirect(302, `${otherHttpsOrigin}/https-target${q}`);
        case "/redirect-img": return redirect(302, `${otherOrigin}/img-target${q}`);
        case "/redirect-fetch": return redirect(302, `${otherOrigin}/fetch-target${q}`);
        case "/redirect-script": return redirect(301, `${otherOrigin}/script-target${q}`);
        case "/redirect-iframe": return redirect(302, `${otherOrigin}/iframe-target${q}`);
        case "/redirect-jsnav": return redirect(302, `${otherOrigin}/jsnav-target${q}`);
        case "/redirect-popup": return redirect(302, `${otherOrigin}/popup-target${q}`);
        case "/redirect-post307": return redirect(307, `${otherOrigin}/post-target${q}`);
        case "/allowed-307": return redirect(307, `${allowedOrigin}/echo${q}`);
        case "/allowed-308": return redirect(308, `${allowedOrigin}/echo${q}`);
        case "/allowed-303": return redirect(303, `${allowedOrigin}/echo${q}`);
        case "/echo": return html("Echo", `<p id="m">${request.method} ${body}</p>`);
        case "/img-page": return html("Img", `<img src="${allowedOrigin}/redirect-img${q}">`);
        case "/fetch-page": return html("Fetch", `<script>fetch('${allowedOrigin}/redirect-fetch${q}').then(() => { document.querySelector('#s').textContent = 'fetch-done'; }, () => { document.querySelector('#s').textContent = 'fetch-failed'; })</script>`);
        case "/script-page": return html("Script", `<script src="${allowedOrigin}/redirect-script${q}"></script>`);
        case "/iframe-page": return html("Iframe", `<iframe src="${allowedOrigin}/redirect-iframe${q}"></iframe>`);
        case "/jsnav-page": return html("Nav", `<script>setTimeout(() => { location.href = '${allowedOrigin}/redirect-jsnav${q}'; }, 50)</script>`);
        case "/jsnav-late-page": return html("Nav late", `<script>setTimeout(() => { location.href = '${allowedOrigin}/redirect-jsnav${q}'; }, 400)</script>`);
        case "/popup-page": return html("Popup", `<script>window.open('${allowedOrigin}/redirect-popup${q}')</script>`);
        case "/post-page": return html("Post", `<form id="f" method="post" action="${allowedOrigin}/redirect-post307${q}"><input name="secret" value="from-allowed"></form><script>setTimeout(() => document.getElementById('f').submit(), 50)</script>`);
        case "/post-allowed-page": {
          const target = new URLSearchParams(q).get("to") ?? "/allowed-307";
          return html("Post allowed", `<form id="f" method="post" action="${allowedOrigin}${target}${q}"><input name="secret" value="kept"></form><script>setTimeout(() => document.getElementById('f').submit(), 50)</script>`);
        }
        case "/direct-fetch-page": return html("Direct fetch", `<script>fetch('${otherOrigin}/direct-fetch${q}').then(() => { document.querySelector('#s').textContent = 'fetch-done'; }, () => { document.querySelector('#s').textContent = 'fetch-failed'; })</script>`);
        case "/ws-page": return html("WS", `<script>try { const ws = new WebSocket('${otherOrigin.replace("http", "ws")}/ws${q}'); ws.onerror = () => { document.querySelector('#s').textContent = 'ws-error'; }; } catch { document.querySelector('#s').textContent = 'ws-threw'; }</script>`);
        default: return html("Allowed", "<p>allowed</p>");
      }
    });
  });
  allowedOrigin = `http://127.0.0.1:${await listen(allowed)}`;
});

afterAll(async () => {
  await Promise.all([allowed, other, otherTls].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

describe.each(ALLOWED_ORIGIN_ENGINES)("allowedOrigins refuses every redirect hop before it leaves the machine (%s)", (engine) => {
  const run = runsOnBrowserEngine(engine);
  const tag = `?engine=${engine}`;
  let provider: OmegaPlaywrightBrowserToolsProvider;

  beforeAll(async () => {
    if (!run) return;
    provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
    await provider.open({ url: `${allowedOrigin}/` });
  }, 60_000);

  afterAll(async () => {
    await provider?.close();
  });

  /** Runs one attempt and reports what reached the other origin and which denials named it. */
  async function attempt(action: () => Promise<unknown>): Promise<{ readonly reached: string[]; readonly denied: boolean }> {
    const before = otherHits.length;
    const denials: unknown[] = [];
    try {
      // A denial recorded while the action ran is either thrown or reported in the action's own snapshot; one recorded after it is thrown below.
      const result = await action() as { readonly evidence?: { readonly originPolicyDenials?: unknown } } | undefined;
      const reported = result?.evidence?.originPolicyDenials;
      if (Array.isArray(reported)) denials.push(...(reported as unknown[]));
    } catch (error) {
      denials.push((error as { readonly denial?: unknown }).denial);
    }
    // A refusal recorded after the action returned is raised by the session's next call, here the settle wait, as a thrown denial.
    const settled = await provider.waitFor({ ms: 700, includeScreenshot: false }).catch((error: unknown) => {
      denials.push((error as { readonly denial?: unknown }).denial);
      return undefined;
    });
    denials.push(...((settled?.evidence.originPolicyDenials ?? []) as unknown[]));
    const denied = denials.some((denial) => {
      const origin = (denial as { readonly targetOrigin?: string } | undefined)?.targetOrigin;
      return origin === otherOrigin || origin === otherHttpsOrigin || origin === otherOrigin.replace("http:", "ws:");
    });
    return { reached: otherHits.slice(before), denied };
  }

  const opens = (path: string) => () => provider.open({ url: `${allowedOrigin}${path}${tag}` });

  it.runIf(run)("a document redirect: browser_open throws BrowserOriginPolicyError", async () => {
    const before = otherHits.length;
    await expect(opens("/redirect-doc")()).rejects.toMatchObject({
      name: "BrowserOriginPolicyError",
      denial: { code: "browser_origin_not_allowed", phase: "route", targetOrigin: otherOrigin }
    });
    await provider.waitFor({ ms: 700, includeScreenshot: false });
    expect(otherHits.slice(before)).toEqual([]);
  }, 30_000);

  it.runIf(run)("a redirect chain whose second hop is on the allowed origin", async () => {
    expect(await attempt(opens("/chain-1"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a redirect to an https origin: no connection reaches it", async () => {
    expect(await attempt(opens("/redirect-https"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("an image whose URL redirects", async () => {
    expect(await attempt(opens("/img-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a fetch() whose URL redirects", async () => {
    expect(await attempt(opens("/fetch-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a script src answered with a 301", async () => {
    expect(await attempt(opens("/script-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("an iframe whose URL redirects", async () => {
    expect(await attempt(opens("/iframe-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a navigation the page starts itself, then a redirect", async () => {
    expect(await attempt(opens("/jsnav-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a navigation the page starts after browser_open returned: the next call raises the refusal", async () => {
    expect(await attempt(opens("/jsnav-late-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a form POST answered with a 307: the body never reaches the other origin", async () => {
    expect(await attempt(opens("/post-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a popup whose URL redirects", async () => {
    expect(await attempt(opens("/popup-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("direct egress stays refused: open, fetch() and a WebSocket to the other origin", async () => {
    await expect(provider.open({ url: `${otherOrigin}/direct-open${tag}` })).rejects.toMatchObject({
      name: "BrowserOriginPolicyError",
      denial: { phase: "preflight", targetOrigin: otherOrigin }
    });
    expect(await attempt(opens("/direct-fetch-page"))).toEqual({ reached: [], denied: true });
    expect(await attempt(opens("/ws-page"))).toEqual({ reached: [], denied: true });
  }, 30_000);

  it.runIf(run)("a 307 and a 308 between allowed URLs keep the POST method and body", async () => {
    for (const status of ["307", "308"]) {
      const before = allowedHits.length;
      await provider.open({ url: `${allowedOrigin}/post-allowed-page${tag}&to=/allowed-${status}` });
      await provider.waitFor({ ms: 700, includeScreenshot: false });
      expect(allowedHits.slice(before)).toContain("POST /echo body=secret=kept");
      expect(await provider.pageText()).toContain("POST secret=kept");
    }
  }, 30_000);

  it.runIf(run)("a 303 after a POST between allowed URLs arrives as a GET, as without the boundary", async () => {
    const before = allowedHits.length;
    await provider.open({ url: `${allowedOrigin}/post-allowed-page${tag}&to=/allowed-303` });
    await provider.waitFor({ ms: 700, includeScreenshot: false });
    expect(allowedHits.slice(before)).toContain("GET /echo");
  }, 30_000);

  it.runIf(run)("the managed per-session path refuses a redirect the same way", async () => {
    const managed = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false });
    try {
      managed.bindSessionAllowedOrigins("redirect-session", [allowedOrigin]);
      managed.bindSession("redirect-session");
      const before = otherHits.length;
      await expect(managed.open({ url: `${allowedOrigin}/redirect-doc${tag}&managed=1` })).rejects.toMatchObject({
        name: "BrowserOriginPolicyError",
        denial: { targetOrigin: otherOrigin, sessionId: "redirect-session" }
      });
      await managed.waitFor({ ms: 500, includeScreenshot: false });
      expect(otherHits.slice(before)).toEqual([]);
    } finally {
      await managed.close();
    }
  }, 60_000);
});

describe("allowedOrigins behind a proxy of the caller's", () => {
  // The caller's proxy: records each request it receives, with its credentials, and forwards an absolute http:
  // request only to this file's loopback servers. Any other host is answered here, so a request the browser sends
  // this proxy by itself never reaches a real host.
  let callerProxy: Server | undefined;
  let callerProxyAddress = "";
  const callerProxyLog: string[] = [];
  const credentials = `Basic ${Buffer.from("agent:fixture-pass").toString("base64")}`;

  beforeAll(async () => {
    callerProxy = createServer((request, response) => {
      callerProxyLog.push(`${request.method} ${request.url ?? ""} auth=${request.headers["proxy-authorization"] ?? "-"}`);
      let target: URL;
      try {
        target = new URL(request.url ?? "");
      } catch {
        response.writeHead(400);
        response.end();
        return;
      }
      if (target.hostname !== "127.0.0.1") {
        request.resume();
        response.writeHead(403);
        response.end();
        return;
      }
      const headers = { ...request.headers };
      delete headers["proxy-authorization"];
      const upstream = httpRequest(
        { host: target.hostname, port: target.port, method: request.method, path: `${target.pathname}${target.search}`, headers },
        (incoming) => {
          response.writeHead(incoming.statusCode ?? 502, incoming.headers);
          incoming.pipe(response);
        }
      );
      upstream.on("error", () => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      request.pipe(upstream);
    });
    callerProxy.on("connect", (request, socket) => {
      callerProxyLog.push(`CONNECT ${request.url ?? ""}`);
      socket.destroy();
    });
    callerProxyAddress = `127.0.0.1:${await listen(callerProxy)}`;
  });

  afterAll(async () => {
    callerProxy?.closeAllConnections();
    await new Promise<void>((resolve) => (callerProxy === undefined ? resolve() : callerProxy.close(() => resolve())));
  });

  describe.each(ALLOWED_ORIGIN_ENGINES)("contextOptions.proxy (%s)", (engine) => {
    it.runIf(runsOnBrowserEngine(engine))("carries the allowed requests with its credentials and never sees a refused hop", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        engine,
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        contextOptions: { proxy: { server: `http://${callerProxyAddress}`, username: "agent", password: "fixture-pass" } }
      });
      try {
        const logStart = callerProxyLog.length;
        await provider.open({ url: `${allowedOrigin}/caller-proxy?engine=${engine}` });
        const before = otherHits.length;
        await expect(provider.open({ url: `${allowedOrigin}/redirect-doc?engine=${engine}&caller-proxy=1` })).rejects.toMatchObject({
          name: "BrowserOriginPolicyError",
          denial: { targetOrigin: otherOrigin }
        });
        await provider.waitFor({ ms: 500, includeScreenshot: false });
        const seen = callerProxyLog.slice(logStart);
        expect(seen).toContain(`GET ${allowedOrigin}/caller-proxy?engine=${engine} auth=${credentials}`);
        expect(seen).toContain(`GET ${allowedOrigin}/redirect-doc?engine=${engine}&caller-proxy=1 auth=${credentials}`);
        expect(seen.filter((line) => line.includes(otherOrigin))).toEqual([]);
        expect(otherHits.slice(before)).toEqual([]);
      } finally {
        await provider.close();
      }
    }, 60_000);
  });

  // A browser's own requests (Chromium's network time, Google account and preconnect requests) take its launch-level
  // proxy, not its context's, so they meet the boundary only if that proxy is an egress proxy too.
  describe.each(ALLOWED_ORIGIN_ENGINES)("launchOptions.proxy (%s)", (engine) => {
    it.runIf(runsOnBrowserEngine(engine))("carries the allowed requests and receives nothing else, the browser's own requests included", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        engine,
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        launchOptions: { proxy: { server: `http://${callerProxyAddress}` } }
      });
      try {
        const logStart = callerProxyLog.length;
        await provider.open({ url: `${allowedOrigin}/caller-proxy?launch=${engine}` });
        await settle(BROWSER_OWN_REQUESTS_MS);
        const seen = callerProxyLog.slice(logStart);
        expect(seen).toContain(`GET ${allowedOrigin}/caller-proxy?launch=${engine} auth=-`);
        expect(seen.filter((line) => !line.includes(`${allowedOrigin}/`))).toEqual([]);
      } finally {
        await provider.close();
      }
    }, 60_000);
  });

  describe("Chromium launch options", () => {
    const run = runsOnBrowserEngine("chromium");

    it.runIf(run)("one --proxy-server= argument carries the allowed requests and receives nothing else, the browser's own requests included", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        launchOptions: { args: [`--proxy-server=${callerProxyAddress}`] }
      });
      try {
        const logStart = callerProxyLog.length;
        await provider.open({ url: `${allowedOrigin}/caller-proxy?arg=1` });
        await settle(BROWSER_OWN_REQUESTS_MS);
        const seen = callerProxyLog.slice(logStart);
        expect(seen).toContain(`GET ${allowedOrigin}/caller-proxy?arg=1 auth=-`);
        expect(seen.filter((line) => !line.includes(`${allowedOrigin}/`))).toEqual([]);
      } finally {
        await provider.close();
      }
    }, 60_000);

    it.runIf(run)("without a proxy of the caller's, the browser's own requests do not leave the machine", async () => {
      // Every other host name resolves to a local trap, so a request Chromium sent by itself, past the egress proxy,
      // would connect there instead of to its real host.
      const trapHits: string[] = [];
      const trap = createNetServer((socket) => {
        trapHits.push("connection");
        socket.destroy();
      });
      const trapPort = await listen(trap);
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        launchOptions: { args: [`--host-resolver-rules=MAP * 127.0.0.1:${trapPort}, EXCLUDE 127.0.0.1`] }
      });
      try {
        await provider.open({ url: `${allowedOrigin}/caller-proxy?direct=1` });
        await settle(BROWSER_OWN_REQUESTS_MS);
        expect(trapHits).toEqual([]);
      } finally {
        await provider.close();
        await new Promise<void>((resolve) => trap.close(() => resolve()));
      }
    }, 60_000);

    it.runIf(run)("a --proxy-server= list with one proxy per scheme throws from the call that starts the browser", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        launchOptions: { args: [`--proxy-server=http=${callerProxyAddress};https=${callerProxyAddress}`] }
      });
      try {
        await expect(provider.open({ url: `${allowedOrigin}/` })).rejects.toThrow(
          "allowedOrigins cannot forward through a per-scheme --proxy-server list; pass launchOptions.proxy."
        );
      } finally {
        await provider.close();
      }
    }, 60_000);

    it.runIf(run)("a proxy scheme the boundary cannot forward through throws from the call that starts the browser", async () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        launchOptions: { proxy: { server: `socks4://${callerProxyAddress}` } }
      });
      try {
        await expect(provider.open({ url: `${allowedOrigin}/` })).rejects.toThrow(
          "allowedOrigins forwards through an http:, https: or socks5: proxy; the configured proxy uses socks4:."
        );
      } finally {
        await provider.close();
      }
    }, 60_000);

    // The egress proxies replace a PAC script and auto-detection, so either would be silently dropped. In Chromium
    // either one wins over a fixed --proxy-server=, so that does not make it go away.
    it.runIf(run).each([
      { label: "--proxy-pac-url=", args: ["--proxy-pac-url=http://CALLER/proxy.pac"] },
      { label: "--proxy-auto-detect", args: ["--proxy-auto-detect"] },
      { label: "--proxy-pac-url= with a --proxy-server=", args: ["--proxy-pac-url=http://CALLER/proxy.pac", "--proxy-server=CALLER"] }
    ])("a $label argument throws from the call that starts the browser instead of being dropped", async ({ args }) => {
      const before = allowedHits.length;
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        launchOptions: { args: args.map((argument) => argument.replace("CALLER", callerProxyAddress)) }
      });
      try {
        await expect(provider.open({ url: `${allowedOrigin}/caller-proxy?pac=1` })).rejects.toThrow(
          "allowedOrigins cannot forward through a proxy auto-config script or proxy auto-detection (--proxy-pac-url, --proxy-auto-detect); pass launchOptions.proxy."
        );
        expect(allowedHits.slice(before)).toEqual([]);
      } finally {
        await provider.close();
      }
    }, 60_000);
  });

  describe("Firefox user preferences", () => {
    it.runIf(runsOnBrowserEngine("firefox"))("a network.proxy.type preference naming a proxy throws from the call that starts the browser instead of being dropped", async () => {
      const before = allowedHits.length;
      const [host, port] = callerProxyAddress.split(":");
      const provider = createOmegaPlaywrightBrowserToolsProvider({
        engine: "firefox",
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        launchOptions: { firefoxUserPrefs: { "network.proxy.type": 1, "network.proxy.http": host!, "network.proxy.http_port": Number(port) } }
      });
      try {
        await expect(provider.open({ url: `${allowedOrigin}/caller-proxy?prefs=1` })).rejects.toThrow(
          "allowedOrigins cannot forward through manual proxy settings set in firefoxUserPrefs (network.proxy.type 1); pass launchOptions.proxy."
        );
        expect(allowedHits.slice(before)).toEqual([]);
      } finally {
        await provider.close();
      }
    }, 60_000);
  });
});

describe.each(ALLOWED_ORIGIN_ENGINES)("the egress proxies stop with their browser (%s)", (engine) => {
  it.runIf(runsOnBrowserEngine(engine))("a browser that dies under the provider leaves no proxy listening on loopback", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
    const listens = (port: number): Promise<boolean> => new Promise<boolean>((resolve) => {
      const socket = netConnect({ host: "127.0.0.1", port });
      socket.once("connect", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    try {
      await provider.open({ url: `${allowedOrigin}/?engine=${engine}&lifetime=1` });
      type EgressProxy = { readonly server: string } | undefined;
      const internals = provider as unknown as { readonly originPolicyProxy?: EgressProxy; readonly originPolicyBrowserProxy?: EgressProxy; readonly browser?: Browser };
      const servers = [internals.originPolicyProxy?.server ?? "", internals.originPolicyBrowserProxy?.server ?? ""];
      for (const server of servers) expect(server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
      const ports = servers.map((server) => Number(new URL(server).port));
      // Not provider.close(): the browser goes away under the provider, as when its process dies.
      await internals.browser!.close();
      let listening = true;
      for (let waited = 0; waited < 3_000 && listening; waited += 100) {
        await settle(100);
        listening = (await Promise.all(ports.map(listens))).some(Boolean);
      }
      expect(listening).toBe(false);
    } finally {
      await provider.close();
    }
  }, 60_000);
});
