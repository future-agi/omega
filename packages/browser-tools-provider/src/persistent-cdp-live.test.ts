import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import { startForwardingProxy } from "../test/forwarding-proxy.js";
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
  const proxy = await startForwardingProxy();
  cleanups.push(() => proxy.close());
  const context = await chromium.launchPersistentContext(directory, {
    executablePath: resolveChromiumExecutablePath(), headless: true,
    // allowedOrigins on an attached Chromium needs WebRTC kept on proxied connections and one proxy for every host
    // (attached-chromium-boundary.ts).
    args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", "--enable-automation", "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", ...proxy.args]
  });
  cleanups.push(() => context.close());
  const endpoint = `http://127.0.0.1:${port}`;
  const origin = `http://127.0.0.1:${sitePort}`;
  const native = context.pages()[0]!; await native.goto(origin);
  return { context, endpoint, origin, hits: () => hits };
}

describe("persistent machine browser CDP attachment", () => {
  it("preserves two duplicate-URL tabs, cookies, native page state and active target across a fresh client", async () => {
    const f = await fixture();
    await f.context.addCookies([{ name: "session", value: "durable", url: f.origin }]);
    const second = await f.context.newPage(); await second.goto(f.origin);
    await second.evaluate(() => { document.body.dataset.retained = "same-renderer"; });
    let active: string | undefined;
    let tabOrder: string[] | undefined;
    const make = () => {
      const provider = createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: f.endpoint,
        persistentCdpSession: { sessionId: "workspace-browser", ...(active ? { activeTabId: active } : {}), ...(tabOrder ? { tabOrder } : {}),
          onTabsChange: tabs => { tabOrder = tabs.map(tab => tab.id); }, onActiveTabChange: id => { active = id; } } });
      cleanups.push(() => provider.close()); provider.bindSession("workspace-browser");
      provider.bindSessionAllowedOrigins("workspace-browser", [f.origin]); return provider;
    };
    const launch = vi.spyOn(chromium, "launch");
    const first = make(); const tabs = await first.listTabs();
    expect(tabs).toHaveLength(2); expect(tabs.every(tab => tab.id.startsWith("target_"))).toBe(true);
    await first.activateTab(tabs[1]!.id); expect(active).toBe(tabs[1]!.id);
    await first.close();
    expect(f.context.pages()).toHaveLength(2); expect(await second.getAttribute("body", "data-retained")).toBe("same-renderer");
    const reconnected = make(); const restored = await reconnected.listTabs();
    expect(restored.map(tab => tab.id)).toEqual(tabs.map(tab => tab.id));
    expect(reconnected.activeTabId()).toBe(tabs[1]!.id);
    expect((await reconnected.storageState() as { cookies: { name: string; value: string }[] }).cookies).toEqual(expect.arrayContaining([expect.objectContaining({ name: "session", value: "durable" })]));
    expect(launch).not.toHaveBeenCalled();
  });

  it("applies the exact-origin boundary to the assigned browser without launching on the host", async () => {
    const f = await fixture(); const denied = createServer((_request, response) => { deniedHits++; response.end("forbidden"); }); let deniedHits = 0;
    const deniedPort = await listen(denied); cleanups.push(() => new Promise<void>(resolve => denied.close(() => resolve())));
    const launch = vi.spyOn(chromium, "launch");
    const provider = createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: f.endpoint, persistentCdpSession: { sessionId: "restricted" } });
    cleanups.push(() => provider.close()); provider.bindSession("restricted"); provider.bindSessionAllowedOrigins("restricted", [f.origin]);
    await provider.open({ url: f.origin });
    await expect(provider.open({ url: `http://127.0.0.1:${deniedPort}` })).rejects.toThrow();
    expect(deniedHits).toBe(0); expect(launch).not.toHaveBeenCalled();
    expect(f.context.pages()[0]!.url()).toBe(`${f.origin}/`);
  });

  it("refuses missing transport and wrong session instead of replacing the browser", async () => {
    const reservation = createServer(); const unused = await listen(reservation); await new Promise<void>(resolve => reservation.close(() => resolve()));
    const launch = vi.spyOn(chromium, "launch");
    const provider = createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: `http://127.0.0.1:${unused}`, persistentCdpSession: { sessionId: "assigned" } });
    cleanups.push(() => provider.close());
    expect(() => provider.bindSession("other")).toThrow("different workspace");
    await expect(provider.listTabs()).rejects.toThrow("not bound");
    provider.bindSession("assigned"); provider.bindSessionAllowedOrigins("assigned", []);
    await expect(provider.listTabs()).rejects.toThrow(); expect(launch).not.toHaveBeenCalled();
  });

  it("starts a fresh task diagnostic window while keeping the same live renderer", async () => {
    const f = await fixture();
    const provider = createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: f.endpoint, persistentCdpSession: { sessionId: "assigned" } });
    cleanups.push(() => provider.close()); provider.bindSession("assigned"); await provider.listTabs();
    provider.beginTaskEvidence("task-one");
    await f.context.pages()[0]!.evaluate(() => { console.info("prior task only"); });
    await provider.captureNativeEvidence();
    provider.beginTaskEvidence("task-two");
    await f.context.pages()[0]!.evaluate(() => { console.info("current task only"); });
    const evidence = await provider.captureNativeEvidence();
    expect(JSON.stringify(evidence.console)).toContain("current task only");
    expect(JSON.stringify(evidence.console)).not.toContain("prior task only");
    expect(f.context.pages()).toHaveLength(1);
  });

  it("rejects conflicting persistent-browser configuration", () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ persistentCdpSession: { sessionId: "a" } })).toThrow();
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ cdpEndpoint: "http://127.0.0.1:1", persistentCdpSession: { sessionId: "a" }, resolveInjectedStorageState: () => ({}) })).toThrow();
  });
});
