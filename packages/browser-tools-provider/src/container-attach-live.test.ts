// VNC-BROWSER Phase 5 — LIVE proof of the PER-SESSION container attach against REAL Chromium acting as the
// per-session "containers" (each a headless Chromium exposing CDP on its own port). Proves the incoherence fix
// end-to-end minus colima: the agent's browser attaches to the session's OWN container over connectOverCDP, a
// fresh container is seeded already-authenticated from the durable store (inject-on-attach), a warm re-browse
// REUSES the same container (no second provision), a bound-session change RECONNECTS to the other container
// WITHOUT killing the first (isolation), and a resolver miss fails CLOSED to an in-process launch.

import net from "node:net";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  resolveChromiumExecutablePath,
  type BrowserContainerAttachment,
  type BrowserContainerResolver
} from "./index.js";

/** Launched "container" Chromium instances + in-process providers to close after each test. */
const launched: Browser[] = [];
const providers: { close(): Promise<void> }[] = [];

// Real Chromium process shutdown can exceed Vitest's 10s hook default when package suites contend for CPU.
const LIVE_CLEANUP_TIMEOUT_MS = 30_000;

afterEach(async () => {
  const providersToClose = providers.splice(0);
  const browsersToClose = launched.splice(0);

  await Promise.allSettled(providersToClose.map((provider) => provider.close()));
  await Promise.allSettled(browsersToClose.map((browser) => browser.close()));
}, LIVE_CLEANUP_TIMEOUT_MS);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForCdp(cdpEndpoint: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpEndpoint}/json/version`);
      if (res.ok) return;
    } catch {
      /* still booting */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`container CDP endpoint never answered: ${cdpEndpoint}`);
}

/** Launch a real headless Chromium acting as ONE session's browser container, exposing CDP on a free port. */
async function launchContainer(): Promise<{ browser: Browser; cdpEndpoint: string }> {
  const port = await freePort();
  const executablePath = resolveChromiumExecutablePath();
  if (executablePath === undefined) throw new Error("No Chromium-compatible executable is available for the live container fixture.");
  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: [`--remote-debugging-port=${port}`],
  });
  launched.push(browser);
  const cdpEndpoint = `http://127.0.0.1:${port}`;
  await waitForCdp(cdpEndpoint);
  return { browser, cdpEndpoint };
}

/** A registry-like resolver over a session→endpoint map; records every resolve (the provision call). */
function resolverOver(map: Map<string, string>): BrowserContainerResolver & { resolves: string[] } {
  const attachmentFor = (cdpEndpoint: string): BrowserContainerAttachment => {
    const port = Number.parseInt(new URL(cdpEndpoint).port, 10);
    return { cdpEndpoint, vncEndpoint: { host: "127.0.0.1", novncPort: port + 1000, cdpPort: port } };
  };
  const self = {
    resolves: [] as string[],
    async resolve(sessionId: string) {
      self.resolves.push(sessionId);
      const ep = map.get(sessionId);
      return ep !== undefined ? attachmentFor(ep) : undefined;
    },
    peek(sessionId: string) {
      const ep = map.get(sessionId);
      return ep !== undefined ? attachmentFor(ep) : undefined;
    }
  };
  return self;
}

const PERSISTED_STATE = {
  cookies: [{ name: "sid", value: "authenticated", domain: "example.com", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" as const }],
  origins: [{ origin: "https://example.com", localStorage: [{ name: "tok", value: "xyz" }] }]
};

describe("OmegaPlaywrightBrowserToolsProvider — LIVE per-session container attach (Phase 5)", () => {
  it("attaches the agent to the session's OWN container, seeds it already-authenticated, and reuses it warm", async () => {
    const containerA = await launchContainer();
    const resolver = resolverOver(new Map([["A", containerA.cdpEndpoint]]));
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      containerResolver: resolver,
      resolveInjectedStorageState: () => PERSISTED_STATE
    });
    providers.push(provider);

    // The take-over authority binds the active session before the agent drives (as PlaywrightBrowserSessionProvider does).
    provider.bindSession("A");
    // First browse → provision (resolve) + connectOverCDP to A's container + inject-on-attach.
    await provider.open({ url: "data:text/html,<title>A</title>ok" });
    expect(resolver.resolves).toEqual(["A"]); // provisioned exactly once
    expect(provider.currentUrl()).toContain("data:text/html");

    // Inject-on-attach: the container's context starts ALREADY-AUTHENTICATED from the durable store.
    const storage = (await provider.storageState()) as { cookies: { name: string; value: string }[] };
    expect(storage.cookies.find((c) => c.name === "sid")?.value).toBe("authenticated");

    // The premium VNC tier resolves to THIS session's container (coherent with the /vnc proxy).
    expect(provider.canVnc("A")).toBe(true);
    const port = Number.parseInt(new URL(containerA.cdpEndpoint).port, 10);
    expect(provider.vncEndpoint("A")).toEqual({ host: "127.0.0.1", cdpPort: port, novncPort: port + 1000 });

    // A warm re-browse of the SAME session REUSES the container — no second provision (grace/reconnect win).
    await provider.snapshot({ action: "snapshot" });
    expect(resolver.resolves).toEqual(["A"]);
  }, 40_000);

  it("reconnects to the OTHER container on a bound-session change WITHOUT killing the first (isolation)", async () => {
    const containerA = await launchContainer();
    const containerB = await launchContainer();
    const resolver = resolverOver(new Map([["A", containerA.cdpEndpoint], ["B", containerB.cdpEndpoint]]));
    const provider = createOmegaPlaywrightBrowserToolsProvider({ containerResolver: resolver });
    providers.push(provider);

    provider.bindSession("A");
    await provider.open({ url: "data:text/html,<title>A</title>a" });
    expect(provider.canVnc("A")).toBe(true);

    // Switch the active session → the shared provider RECONNECTS to B's container.
    provider.bindSession("B");
    await provider.open({ url: "data:text/html,<title>B</title>b" });
    expect(resolver.resolves).toEqual(["A", "B"]);
    expect(provider.canVnc("B")).toBe(true);

    // Switch back to A: reconnect to A's still-live container and recover its original page, not B's page.
    provider.bindSession("A");
    const returnedA = await provider.snapshot({ action: "snapshot" });
    expect(returnedA.title).toBe("A");
    expect(returnedA.textPreview).toContain("a");
    expect(returnedA.textPreview).not.toContain("b");
    expect(resolver.resolves).toEqual(["A", "B", "A"]);

    // A's container was DISCONNECTED (client), never killed — it is still alive + reconnectable (no leak).
    expect(containerA.browser.isConnected()).toBe(true);
    const reattach = await chromium.connectOverCDP(containerA.cdpEndpoint);
    expect(reattach.isConnected()).toBe(true);
    await reattach.close();
  }, 60_000);

  it("fails CLOSED to an in-process launch when the session has no container (over quota / unavailable)", async () => {
    const resolver = resolverOver(new Map()); // resolve always misses ⇒ no container
    const provider = createOmegaPlaywrightBrowserToolsProvider({ containerResolver: resolver });
    providers.push(provider);

    provider.bindSession("C");
    // No container ⇒ the agent still browses on a real in-process browser (the light CDP tier stays available).
    await provider.open({ url: "data:text/html,<title>C</title>c" });
    expect(provider.currentUrl()).toContain("data:text/html");
    expect(provider.canScreencast()).toBe(true); // in-process Chromium ⇒ CDP screencast tier available
    expect(provider.canVnc("C")).toBe(false); // premium VNC tier fail-closed (no container)
  }, 40_000);
});

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("a3-agent-browser-01: one-time container storage restoration", () => {
  it("preserves changes, deletion and clear across documents, tabs and a warm CDP reconnect", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>Preferences</title><script>document.title = localStorage.getItem('theme') || 'empty'</script>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    try {
      const container = await launchContainer();
      const resolver = resolverOver(new Map([["A", container.cdpEndpoint]]));
      const saved = { cookies: [], origins: [{ origin, localStorage: [{ name: "theme", value: "light" }, { name: "token", value: "old" }] }] };
      const makeProvider = () => {
        const provider = createOmegaPlaywrightBrowserToolsProvider({ containerResolver: resolver, resolveInjectedStorageState: () => saved, screenshot: false });
        providers.push(provider);
        provider.bindSession("A");
        return provider;
      };
      const provider = makeProvider();
      await provider.open({ url: origin });
      const page = (provider as unknown as { page: import("playwright").Page }).page;
      expect(await page.title()).toBe("light");
      expect((await provider.storageState() as { cookies: unknown[] }).cookies).toEqual([]);
      await page.evaluate(() => { localStorage.setItem("theme", "dark"); localStorage.removeItem("token"); });
      await page.reload();
      expect(await page.title()).toBe("dark");
      expect(await page.evaluate(() => localStorage.getItem("token"))).toBeNull();
      const tab = await page.context().newPage();
      await tab.goto(origin);
      expect(await tab.title()).toBe("dark");
      await tab.evaluate(() => localStorage.clear());
      await provider.close();

      const reconnected = makeProvider();
      await reconnected.open({ url: origin });
      const warmPage = (reconnected as unknown as { page: import("playwright").Page }).page;
      expect(await warmPage.title()).toBe("empty");
      expect(await warmPage.evaluate(() => localStorage.length)).toBe(0);
    } finally {
      // afterEach closes Chromium only AFTER this test settles. Do not wait here for its keep-alive
      // or speculative connections to close, or an assertion failure becomes a 60-second timeout.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  }, 60_000);
});

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("a3-lifecycle-limits-01: container capacity release", () => {
  it("keeps the fallback URL, tabs and unsaved form when another session frees a container slot", async () => {
    const container = await launchContainer();
    const available = new Map<string, string>();
    const resolver = resolverOver(available);
    const provider = createOmegaPlaywrightBrowserToolsProvider({ containerResolver: resolver, screenshot: false });
    providers.push(provider);
    provider.bindSession("B");
    const url = "data:text/html," + encodeURIComponent("<title>Unsaved form</title><input aria-label='Draft'>");
    await provider.open({ url });
    await provider.type({ label: "Draft", text: "unsaved work" });
    const page = (provider as unknown as { page: import("playwright").Page }).page;
    const otherTab = await page.context().newPage();
    await otherTab.setContent("<title>Research notes</title><main>keep this tab</main>");
    const tabs = await provider.listTabs();
    await provider.activateTab(tabs.find((tab) => tab.title === "Unsaved form")!.id);
    resolver.resolves.length = 0;

    // Models A's grace expiry: the next resolve could provision B, but B already has a live page.
    available.set("B", container.cdpEndpoint);
    const snapshot = await provider.snapshot({ action: "snapshot" });
    expect(snapshot.url).toBe(url);
    expect(snapshot.title).toBe("Unsaved form");
    expect(page.isClosed()).toBe(false);
    expect(await page.getByLabel("Draft").inputValue()).toBe("unsaved work");
    expect(otherTab.isClosed()).toBe(false);
    expect((await provider.listTabs()).map((tab) => tab.id).sort()).toEqual(tabs.map((tab) => tab.id).sort());
    expect(resolver.resolves).toEqual([]);
  }, 40_000);
});
