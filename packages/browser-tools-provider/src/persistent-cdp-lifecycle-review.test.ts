import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright";
import { createOmegaPlaywrightBrowserToolsProvider, resolveChromiumExecutablePath } from "./index.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); }, 30_000);
async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No port");
  return address.port;
}
async function fixture() {
  const reservation = createServer(); const port = await listen(reservation);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  let hits = 0;
  const site = createServer((_request, response) => { hits++; response.end('<html><head><title>Same tab title</title><link rel="icon" href="data:,"></head><body>Persisted page</body></html>'); });
  const sitePort = await listen(site);
  cleanups.push(() => new Promise<void>(resolve => site.close(() => resolve())));
  const directory = await mkdtemp(path.join(tmpdir(), "omega-persistent-cdp-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const context = await chromium.launchPersistentContext(directory, {
    executablePath: resolveChromiumExecutablePath(), headless: true,
    args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"]
  });
  cleanups.push(() => context.close());
  const endpoint = `http://127.0.0.1:${port}`;
  const origin = `http://127.0.0.1:${sitePort}`;
  const native = context.pages()[0]!; await native.goto(origin);
  return { context, endpoint, origin, hits: () => hits };
}

import { BrowserTabManager } from "./browser-tab-manager.js";

function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
function assigned(endpoint: string) {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: endpoint, persistentCdpSession: { sessionId: "review-session" } });
  cleanups.push(() => provider.close()); provider.bindSession("review-session"); return provider;
}

describe("persistent CDP lifecycle causals", () => {
  it("coalesces concurrent first attachment into exactly one CDP client", async () => {
    const f = await fixture(); const gate = deferred(); const entered = deferred();
    const connected: Browser[] = [];
    const connect = chromium.connectOverCDP.bind(chromium);
    const spy = vi.spyOn(chromium, "connectOverCDP").mockImplementation(async (endpoint, options) => {
      entered.resolve(); await gate.promise;
      const client = await connect(endpoint, options); connected.push(client); return client;
    });
    cleanups.push(async () => { gate.resolve(); for (const browser of connected) await browser.close(); });
    const provider = assigned(f.endpoint);
    const first = provider.listTabs(); const second = provider.listTabs(); const third = provider.listTabs();
    await entered.promise; gate.resolve();
    const results = await Promise.all([first, second, third]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(results.every(tabs => tabs.length === 1 && tabs[0]!.id.startsWith("target_"))).toBe(true);
    expect(new Set(results.map(tabs => tabs[0]!.id)).size).toBe(1);
  }, 20_000);

  it("drains an initial attach when close wins and leaves no resurrected CDP client", async () => {
    const f = await fixture(); const gate = deferred(); const entered = deferred(); const connected: Browser[] = [];
    const connect = chromium.connectOverCDP.bind(chromium);
    vi.spyOn(chromium, "connectOverCDP").mockImplementation(async (endpoint, options) => {
      entered.resolve(); await gate.promise;
      const client = await connect(endpoint, options); connected.push(client); return client;
    });
    cleanups.push(async () => { gate.resolve(); for (const browser of connected) await browser.close(); });
    const provider = assigned(f.endpoint);
    const opening = provider.listTabs(); await entered.promise;
    const closing = provider.close(); gate.resolve();
    await Promise.allSettled([opening, closing]);
    expect(connected.length).toBe(1);
    expect(connected.every(client => !client.isConnected())).toBe(true);
    expect(provider.activeTabId()).toBeUndefined();
    expect(f.context.pages()).toHaveLength(1);
  }, 20_000);

  it("keeps surviving tabs usable when a popup closes during target identity lookup", async () => {
    const f = await fixture(); const popup = await f.context.newPage(); const gate = deferred();
    const manager = new BrowserTabManager(f.context, { identityForPage: async page => {
      if (page === popup) await gate.promise;
      const channel = await f.context.newCDPSession(page);
      try { return `target_${(await channel.send("Target.getTargetInfo")).targetInfo.targetId}`; }
      finally { await channel.detach(); }
    } });
    cleanups.push(async () => { gate.resolve(); manager.dispose(); });
    manager.attach(); await popup.close(); gate.resolve();
    await expect(manager.ready()).resolves.toBeUndefined();
    const tabs = manager.list(); expect(tabs).toHaveLength(1); expect(tabs[0]!.id.startsWith("target_")).toBe(true);
    expect(manager.activate(tabs[0]!.id)[0]!.active).toBe(true);
  });

  it("returns the first replacement tab with a target identity when attaching an empty context", async () => {
    const f = await fixture(); for (const page of f.context.pages()) await page.close();
    const provider = assigned(f.endpoint);
    const tabs = await provider.listTabs();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.id).toMatch(/^target_[A-Za-z0-9_-]+$/u);
    expect(provider.activeTabId()).toBe(tabs[0]!.id);
    expect(f.context.pages()).toHaveLength(1);
  });
  it("records a new tab in the current task window after diagnostics rotate", async () => {
    const f = await fixture(); const provider = assigned(f.endpoint);
    await provider.listTabs(); provider.beginTaskEvidence("first-task");
    await f.context.pages()[0]!.evaluate(() => console.info("only first task"));
    await provider.captureNativeEvidence();
    provider.beginTaskEvidence("next-task");
    await provider.openTab(f.origin);
    const page = f.context.pages().at(-1)!;
    await page.evaluate(() => console.info("new tab current task"));
    const evidence = await provider.captureNativeEvidence();
    expect(JSON.stringify(evidence.console)).toContain("new tab current task");
    expect(JSON.stringify(evidence.console)).not.toContain("only first task");
  });

});
