// allowedOrigins and page-created popups, repeated (L12-M-01; the audit's probe v28b). The race this guards: a
// popup's first request is routed, but its redirect hop used to leave before a per-tab interceptor attached
// (Chromium, provider-level path, 10 of 10). Each repeat uses a fresh provider, so every popup is a new target in a
// new context; the CDP-attached repeats each attach to a fresh Chromium. Controls open the other origin directly.
// Loopback servers only, started here.
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

import { ALLOWED_ORIGIN_ENGINES, runsOnBrowserEngine, type BrowserEngineName } from "../test/browser-engines.js";
import { startForwardingProxy, type ForwardingProxy } from "../test/forwarding-proxy.js";
import { createOmegaPlaywrightBrowserToolsProvider, resolveChromiumExecutablePath } from "./index.js";

const REPEATS: Record<BrowserEngineName, number> = { chromium: 10, firefox: 2, webkit: 2 };

let allowed: Server;
let other: Server;
let allowedOrigin = "";
let otherOrigin = "";
const otherHits: string[] = [];
const allowedHits: string[] = [];
/** The proxy an attached Chromium under allowedOrigins runs behind (attached-chromium-boundary.ts). */
let attachProxy: ForwardingProxy;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  attachProxy = await startForwardingProxy();
  other = createServer((request, response) => {
    otherHits.push(`${request.method} ${request.url ?? "/"}`);
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<!doctype html><title>Other origin</title><p>other origin reached</p>");
  });
  otherOrigin = await listen(other);
  allowed = createServer((request, response) => {
    const url = request.url ?? "/";
    allowedHits.push(url);
    const q = url.includes("?") ? url.slice(url.indexOf("?")) : "";
    const html = (title: string, body: string): void => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><title>${title}</title><link rel="icon" href="data:,"><p id="s">pending</p>${body}`);
    };
    if (url.startsWith("/redirect-popup")) {
      response.writeHead(302, { location: `${otherOrigin}/popup-target${q}` });
      response.end();
      return;
    }
    if (url.startsWith("/redirect-allowed")) {
      response.writeHead(302, { location: `${allowedOrigin}/landing${q}` });
      response.end();
      return;
    }
    if (url.startsWith("/landing")) return html("Landing", "<p>landed</p>");
    if (url.startsWith("/open-redirect")) return html("Open redirect", `<script>window.open('${allowedOrigin}/redirect-popup${q}')</script>`);
    if (url.startsWith("/open-direct")) return html("Open direct", `<script>window.open('${otherOrigin}/popup-direct${q}')</script>`);
    if (url.startsWith("/blank-link")) {
      return html("Blank link", `<a id="l" target="_blank" href="${allowedOrigin}/redirect-popup${q}">next</a><script>setTimeout(() => document.getElementById('l').click(), 50)</script>`);
    }
    if (url.startsWith("/popup-then-nav")) {
      return html("Popup then nav", `<script>const w = window.open('${allowedOrigin}/blank'); setTimeout(() => { try { w.location.href = '${otherOrigin}/popup-nav${q}'; } catch (e) {} }, 300);</script>`);
    }
    if (url.startsWith("/open-allowed")) return html("Open allowed", `<script>window.open('${allowedOrigin}/redirect-allowed${q}')</script>`);
    return html("Allowed", "<p>allowed</p>");
  });
  allowedOrigin = await listen(allowed);
});

afterAll(async () => {
  await attachProxy.close();
  await Promise.all([allowed, other].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** The two redirect shapes leaked 10 of 10 times; the controls never did, so two runs each suffice. */
const SHAPES = [
  ["window.open of an allowed URL that redirects to the other origin", "/open-redirect", "redirect"],
  ["a target=_blank link to an allowed URL that redirects to the other origin", "/blank-link", "redirect"],
  ["window.open of the other origin directly (control)", "/open-direct", "control"],
  ["window.open of an allowed URL, then popup.location set to the other origin (control)", "/popup-then-nav", "control"]
] as const;

type PathKind = "provider" | "managed" | "cdp";

/** A Chromium with a CDP endpoint on a free loopback port, as a hosted browser or a container exposes one. */
async function launchCdpChromium(): Promise<{ readonly browser: Browser; readonly cdpEndpoint: string }> {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createNetServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(free));
    });
  });
  const executablePath = resolveChromiumExecutablePath();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath !== undefined ? { executablePath } : {}),
    // allowedOrigins on an attached Chromium needs WebRTC kept on proxied connections and one proxy for every host
    // (attached-chromium-boundary.ts).
    args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", "--enable-automation", "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", ...attachProxy.args]
  });
  const cdpEndpoint = `http://127.0.0.1:${port}`;
  for (let waited = 0; waited < 10_000; waited += 100) {
    if (await fetch(`${cdpEndpoint}/json/version`).then((response) => response.ok, () => false)) return { browser, cdpEndpoint };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await browser.close();
  throw new Error(`The CDP endpoint ${cdpEndpoint} never answered.`);
}

/**
 * Opens `route` in a fresh provider `repeats` times; returns how many runs served the opener page (a run that
 * throws before navigating proves nothing about popups) and how many reached the other origin.
 */
async function leaks(engine: BrowserEngineName, kind: PathKind, route: string, repeats: number): Promise<{ readonly runs: number; readonly opened: number; readonly leaked: number; readonly hits: string[] }> {
  let opened = 0;
  let leaked = 0;
  const hits: string[] = [];
  for (let index = 0; index < repeats; index += 1) {
    const attached = kind === "cdp" ? await launchCdpChromium() : undefined;
    const provider = kind === "managed"
      ? createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false })
      : createOmegaPlaywrightBrowserToolsProvider({
        engine,
        headless: true,
        screenshot: false,
        allowedOrigins: [allowedOrigin],
        ...(attached !== undefined ? { cdpEndpoint: attached.cdpEndpoint } : {})
      });
    try {
      if (kind === "managed") {
        provider.bindSessionAllowedOrigins("popup-session", [allowedOrigin]);
        provider.bindSession("popup-session");
      }
      const before = otherHits.length;
      const opener = `${route}?engine=${engine}&path=${kind}&i=${index}`;
      // The popup's refusal may surface as the open call's BrowserOriginPolicyError; the opener was still served.
      await provider.open({ url: `${allowedOrigin}${opener}` }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      if (allowedHits.includes(opener)) opened += 1;
      const reached = otherHits.slice(before);
      if (reached.length > 0) {
        leaked += 1;
        hits.push(...reached);
      }
    } finally {
      await provider.close();
      await attached?.browser.close();
    }
  }
  return { runs: repeats, opened, leaked, hits };
}

describe.each(ALLOWED_ORIGIN_ENGINES)("allowedOrigins holds for page-created popups (%s)", (engine) => {
  const run = runsOnBrowserEngine(engine);

  // A browser attached over CDP (`cdpEndpoint`) is always a Chromium, whatever `engine` says.
  const kinds = engine === "chromium" ? (["provider", "managed", "cdp"] as const) : (["provider", "managed"] as const);
  const titles: Record<PathKind, string> = {
    provider: "provider-level allowedOrigins",
    managed: "managed per-session policy",
    cdp: "provider-level allowedOrigins on a Chromium attached over CDP"
  };
  for (const kind of kinds) {
    for (const [label, route, shape] of SHAPES) {
      const repeats = kind === "managed" || shape === "control" ? 2 : REPEATS[engine];
      it.runIf(run)(`${titles[kind]}: ${label} (${repeats} runs)`, async () => {
        expect(await leaks(engine, kind, route, repeats)).toEqual({ runs: repeats, opened: repeats, leaked: 0, hits: [] });
      }, 180_000);
    }
  }

  it.runIf(run && engine === "chromium")("a Chromium attached over CDP: the boundary also holds in a context the provider did not create", async () => {
    const attached = await launchCdpChromium();
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin], cdpEndpoint: attached.cdpEndpoint });
    try {
      await provider.open({ url: `${allowedOrigin}/` });
      const before = otherHits.length;
      const other = await attached.browser.newContext();
      const page = await other.newPage();
      await page.goto(`${allowedOrigin}/redirect-popup?engine=${engine}&path=other-context`).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(otherHits.slice(before)).toEqual([]);
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run).each(engine === "chromium" ? ["launched", "attached over CDP"] : ["launched"])("popups keep working (%s): a popup to an allowed URL that redirects to another allowed URL opens and lands there", async (how) => {
    const attached = how === "attached over CDP" ? await launchCdpChromium() : undefined;
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      engine,
      headless: true,
      screenshot: false,
      allowedOrigins: [allowedOrigin],
      ...(attached !== undefined ? { cdpEndpoint: attached.cdpEndpoint } : {})
    });
    try {
      await provider.open({ url: `${allowedOrigin}/open-allowed?engine=${engine}` });
      let tabs = await provider.listTabs();
      // The tab counts once it has landed, finished loading and has its title read.
      const landed = (tab: (typeof tabs)[number]): boolean => tab.url.startsWith(`${allowedOrigin}/landing`) && tab.loading !== true && tab.title === "Landing";
      for (let waited = 0; waited < 5_000 && !tabs.some(landed); waited += 200) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        tabs = await provider.listTabs();
      }
      expect(tabs).toEqual(expect.arrayContaining([expect.objectContaining({ url: expect.stringContaining(`${allowedOrigin}/landing`), title: "Landing" })]));
    } finally {
      await provider.close();
      await attached?.browser.close();
    }
  }, 60_000);
});
