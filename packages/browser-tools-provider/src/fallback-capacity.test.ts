import type { Browser, Page } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { createOmegaPlaywrightBrowserToolsProvider, type BrowserContainerAttachment } from "./index.js";

function fixture() {
  let available = false;
  let pageClosed = false;
  let browserConnected = true;
  const attachment: BrowserContainerAttachment = {
    cdpEndpoint: "http://127.0.0.1:9222",
    vncEndpoint: { host: "127.0.0.1", novncPort: 6080, cdpPort: 9222 },
  };
  const resolve = vi.fn(async () => available ? attachment : undefined);
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    containerResolver: { resolve, peek: () => undefined },
  });
  const state = provider as unknown as {
    page: Page | undefined;
    browser: Browser | undefined;
    pageSessionId: string | undefined;
    connectedOverCdp: boolean;
    connectedContainerSessionId: string | undefined;
    getPage(): Promise<Page>;
    launchInProcess(): Promise<Page>;
    connectContainer(sessionId: string, attachment: BrowserContainerAttachment): Promise<void>;
    teardownConnection(): Promise<void>;
  };
  const fallback = { isClosed: () => pageClosed } as Page;
  const container = { isClosed: () => false } as Page;
  const launch = vi.spyOn(state, "launchInProcess").mockImplementation(async () => {
    state.page = fallback;
    state.browser = { isConnected: () => browserConnected } as Browser;
    state.connectedOverCdp = false;
    return fallback;
  });
  const teardown = vi.spyOn(state, "teardownConnection").mockImplementation(async () => {
    state.page = undefined;
    state.browser = undefined;
    state.pageSessionId = undefined;
  });
  const connect = vi.spyOn(state, "connectContainer").mockImplementation(async (sessionId) => {
    state.page = container;
    state.pageSessionId = sessionId;
    state.connectedOverCdp = true;
    state.connectedContainerSessionId = sessionId;
  });
  provider.bindSession("B");
  return {
    provider, state, fallback, container, resolve, launch, teardown, connect,
    freeCapacity: () => { available = true; },
    closePage: () => { pageClosed = true; },
    disconnectBrowser: () => { browserConnected = false; },
  };
}

describe("a3-lifecycle-limits-01: stable fallback across container capacity changes", () => {
  it("reuses the healthy same-session fallback before consulting newly free capacity", async () => {
    const f = fixture();
    expect(await f.state.getPage()).toBe(f.fallback);
    f.freeCapacity();
    expect(await f.state.getPage()).toBe(f.fallback);
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.launch).toHaveBeenCalledTimes(1);
    expect(f.teardown).not.toHaveBeenCalled();
    expect(f.connect).not.toHaveBeenCalled();
  });

  it("still tears down the fallback when the bound session changes", async () => {
    const f = fixture();
    await f.state.getPage();
    f.freeCapacity();
    f.provider.bindSession("C");
    expect(await f.state.getPage()).toBe(f.container);
    expect(f.resolve).toHaveBeenLastCalledWith("C");
    expect(f.teardown).toHaveBeenCalledOnce();
    expect(f.state.pageSessionId).toBe("C");
  });

  it("does not reuse a fallback created before a session origin policy was bound", async () => {
    const f = fixture();
    await f.state.getPage();
    f.freeCapacity();
    f.provider.bindSessionAllowedOrigins("B", ["https://allowed.example"]);
    expect(await f.state.getPage()).toBe(f.container);
    expect(f.teardown).toHaveBeenCalledOnce();
    expect(f.connect).toHaveBeenCalledOnce();
  });

  it.each(["closed page", "disconnected browser"])("can replace a dead fallback (%s)", async (reason) => {
    const f = fixture();
    await f.state.getPage();
    if (reason === "closed page") f.closePage();
    else f.disconnectBrowser();
    f.freeCapacity();
    expect(await f.state.getPage()).toBe(f.container);
    expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.teardown).toHaveBeenCalledOnce();
  });

  it("still attaches a cold session directly when a container is available", async () => {
    const f = fixture();
    f.freeCapacity();
    expect(await f.state.getPage()).toBe(f.container);
    expect(f.launch).not.toHaveBeenCalled();
    expect(f.connect).toHaveBeenCalledOnce();
  });
});
