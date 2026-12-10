import { EventEmitter } from "node:events";
import type { Browser } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachProxyAuth, parseProxyUrl } from "./proxy-auth.js";

const credentials = { username: "fixture-proxy-user", password: "fixture-proxy-password" };
const enable = { handleAuthRequests: true, patterns: [{ urlPattern: "*" }] };

class FakeSession extends EventEmitter {
  targetInfos: Array<{ type: string; url: string }> = [];
  send = vi.fn(async (method: string, _params?: unknown): Promise<unknown> => (
    method === "Target.getTargets" ? { targetInfos: this.targetInfos } : {}
  ));
  detach = vi.fn(async (): Promise<void> => {});
}
class FakePage extends EventEmitter {
  readonly session = new FakeSession();
  private closed = false;
  isClosed = () => this.closed;
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
}
class FakeContext extends EventEmitter {
  readonly openPages: FakePage[] = [];
  pages = () => this.openPages.filter((page) => !page.isClosed());
  newCDPSession = vi.fn(async (page: FakePage) => page.session);
  addPage(): FakePage {
    const page = new FakePage();
    this.openPages.push(page);
    this.emit("page", page);
    return page;
  }
}
class FakeBrowser extends EventEmitter {
  readonly root = new FakeSession();
  readonly openContexts: FakeContext[] = [];
  contexts = () => [...this.openContexts];
  newBrowserCDPSession = vi.fn(async () => this.root);
  addContext(): FakeContext {
    const context = new FakeContext();
    this.openContexts.push(context);
    return context;
  }
}
const handles: Array<{ detach(): Promise<void> }> = [];
async function attach(browser: FakeBrowser) {
  const handle = await attachProxyAuth(browser as unknown as Browser, credentials);
  handles.push(handle);
  return handle;
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function challenge(session: FakeSession, source: string | undefined, requestId = "request-1") {
  session.emit("Fetch.authRequired", { requestId, authChallenge: { source } });
}
function authReplies(session: FakeSession) {
  return session.send.mock.calls.filter(([method]) => method === "Fetch.continueWithAuth").map(([, params]) => params);
}
const provide = (requestId = "request-1") => ({ requestId, authChallengeResponse: { response: "ProvideCredentials", ...credentials } });
const cancel = (requestId = "request-1") => ({ requestId, authChallengeResponse: { response: "CancelAuth" } });

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.detach()));
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("parseProxyUrl", () => {
  it("strips userinfo, paths, queries and fragments from the server and decodes credentials", () => {
    expect(parseProxyUrl("https://fixture%40user:p%3Ass%2Fword@proxy.example:8443/path?private=value#fragment")).toEqual({
      server: "https://proxy.example:8443", username: "fixture@user", password: "p:ss/word"
    });
  });

  it("returns explicit default ports and no credential properties without userinfo", () => {
    expect(parseProxyUrl("http://proxy.example")).toEqual({ server: "http://proxy.example:80" });
    expect(parseProxyUrl("https://proxy.example:443/")).toEqual({ server: "https://proxy.example:443" });
    expect(parseProxyUrl("http://[::1]:8080/")).toEqual({ server: "http://[::1]:8080" });
  });

  it("preserves empty passwords and password-only userinfo", () => {
    expect(parseProxyUrl("http://fixture@proxy.example:8080")).toEqual({ server: "http://proxy.example:8080", username: "fixture", password: "" });
    expect(parseProxyUrl("http://:fixture@proxy.example:8080")).toEqual({ server: "http://proxy.example:8080", username: "", password: "fixture" });
  });

  it.each(["socks5", "socks5h", "ftp", "file", "ws", "data"])("refuses the %s scheme without exposing credentials", (scheme) => {
    expect(() => parseProxyUrl(`${scheme}://fixture:${credentials.password}@proxy.example:8080`)).toThrow("Invalid HTTP(S) proxy URL");
  });

  it.each([
    `http://fixture:${credentials.password}@`,
    `http://fixture:${credentials.password}@proxy.example:99999`,
    `http://fixture:${credentials.password}%ZZ@proxy.example`,
    `not-a-url-${credentials.password}`,
    "https:proxy.example"
  ])("sanitizes parsing errors without retaining a cause or parser input (%#)", (value) => {
    let error: unknown;
    try { parseProxyUrl(value); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Invalid HTTP(S) proxy URL");
    expect((error as Error).stack).not.toContain(credentials.password);
    expect(error).not.toHaveProperty("cause");
    expect(error).not.toHaveProperty("input");
  });
});

describe("attachProxyAuth", () => {
  it.each(["worker", "shared_worker", "service_worker"])("refuses a pre-existing %s target before enabling Fetch", async (type) => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    context.addPage();
    browser.root.targetInfos.push({ type, url: "https://example.test/worker.js" });
    await expect(attach(browser)).rejects.toThrow("Could not attach proxy authentication");
    expect(browser.root.send).toHaveBeenCalledWith("Target.getTargets");
    expect(browser.root.send).not.toHaveBeenCalledWith("Fetch.enable", enable);
    expect(context.newCDPSession).not.toHaveBeenCalled();
    expect(browser.root.detach).toHaveBeenCalledTimes(1);
    expect(browser.listenerCount("disconnected")).toBe(0);
  });

  it.each(["https://example.test/already-loaded", "about:blank#already-navigated"])("refuses an already-navigated page (%s)", async (url) => {
    const browser = new FakeBrowser();
    browser.root.targetInfos.push({ type: "page", url });
    await expect(attach(browser)).rejects.toThrow("Could not attach proxy authentication");
    expect(browser.root.send).not.toHaveBeenCalledWith("Fetch.enable", enable);
    expect(browser.root.detach).toHaveBeenCalledTimes(1);
  });

  it.each(["about:blank", ""])("allows only blank pages and checks targets before enabling Fetch (%s)", async (url) => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const pages = [context.addPage(), context.addPage()];
    browser.root.targetInfos.push({ type: "page", url: "about:blank" }, { type: "page", url });
    await attach(browser);
    expect(browser.newBrowserCDPSession).toHaveBeenCalledTimes(1);
    expect(browser.root.send.mock.calls.slice(0, 2)).toEqual([["Target.getTargets"], ["Fetch.enable", enable]]);
    for (const page of pages) expect(page.session.send).toHaveBeenCalledWith("Fetch.enable", enable);
  });

  it("refuses existing targets without exposing a password from their URL", async () => {
    const browser = new FakeBrowser();
    const url = `https://${credentials.username}:${credentials.password}@example.test/`;
    browser.root.targetInfos.push({ type: "page", url });
    let error: unknown;
    try { await attach(browser); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Could not attach proxy authentication");
    expect((error as Error).stack).not.toContain(credentials.password);
    expect((error as Error).stack).not.toContain(url);
    expect(error).not.toHaveProperty("cause");
    expect(error).not.toHaveProperty("input");
    expect(browser.root.detach).toHaveBeenCalledTimes(1);
  });

  it("enables Fetch on the browser target and every existing page across contexts", async () => {
    const browser = new FakeBrowser();
    const a = browser.addContext();
    const b = browser.addContext();
    const pages = [a.addPage(), a.addPage(), b.addPage()];
    await attach(browser);
    expect(browser.root.send).toHaveBeenCalledWith("Fetch.enable", enable);
    for (const page of pages) expect(page.session.send).toHaveBeenCalledWith("Fetch.enable", enable);
    expect(a.newCDPSession).toHaveBeenCalledTimes(2);
    expect(b.newCDPSession).toHaveBeenCalledTimes(1);
  });

  it("attaches a later page/popup once even when its event is repeated", async () => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    await attach(browser);
    const popup = context.addPage();
    context.emit("page", popup);
    await flush();
    expect(context.newCDPSession).toHaveBeenCalledTimes(1);
    expect(popup.session.send).toHaveBeenCalledWith("Fetch.enable", enable);
    challenge(popup.session, "Proxy");
    expect(authReplies(popup.session)).toEqual([provide()]);
  });

  it("discovers future contexts without a fictitious Playwright browser context event", async () => {
    vi.useFakeTimers();
    const browser = new FakeBrowser();
    await attach(browser);
    const context = browser.addContext();
    const page = context.addPage();
    // The browser-scoped handler is already active while the new context is discovered.
    challenge(browser.root, "Proxy", "new-context-request");
    expect(authReplies(browser.root)).toEqual([provide("new-context-request")]);
    await vi.advanceTimersByTimeAsync(250);
    expect(page.session.send).toHaveBeenCalledWith("Fetch.enable", enable);
    const popup = context.addPage();
    await flush();
    expect(popup.session.send).toHaveBeenCalledWith("Fetch.enable", enable);
    expect(browser.listenerCount("context")).toBe(0);
    expect(browser.listenerCount("targetcreated")).toBe(0);
  });

  it("answers proxy challenges only with credentials in the CDP auth message", async () => {
    const browser = new FakeBrowser();
    const page = browser.addContext().addPage();
    await attach(browser);
    challenge(page.session, "Proxy");
    expect(authReplies(page.session)).toEqual([provide()]);
    const otherMessages = page.session.send.mock.calls.filter(([method]) => method !== "Fetch.continueWithAuth");
    expect(JSON.stringify(otherMessages)).not.toContain(credentials.password);
  });

  it("handles browser-target worker requests without any page object", async () => {
    const browser = new FakeBrowser();
    await attach(browser);
    challenge(browser.root, "Proxy", "worker-request");
    browser.root.emit("Fetch.requestPaused", { requestId: "worker-request" });
    expect(authReplies(browser.root)).toEqual([provide("worker-request")]);
    expect(browser.root.send).toHaveBeenCalledWith("Fetch.continueRequest", { requestId: "worker-request" });
  });

  it.each(["Server", "proxy", undefined])("cancels non-proxy or missing challenge source (%s)", async (source) => {
    const browser = new FakeBrowser();
    const page = browser.addContext().addPage();
    await attach(browser);
    challenge(page.session, source);
    expect(authReplies(page.session)).toEqual([cancel()]);
    expect(JSON.stringify(authReplies(page.session))).not.toContain(credentials.password);
  });

  it("continues every paused request without changing headers or adding credentials", async () => {
    const browser = new FakeBrowser();
    const page = browser.addContext().addPage();
    await attach(browser);
    for (const requestId of ["one", "two", "one"]) page.session.emit("Fetch.requestPaused", { requestId });
    expect(page.session.send.mock.calls.filter(([method]) => method === "Fetch.continueRequest")).toEqual([
      ["Fetch.continueRequest", { requestId: "one" }],
      ["Fetch.continueRequest", { requestId: "two" }],
      ["Fetch.continueRequest", { requestId: "one" }]
    ]);
  });

  it("cancels the fourth and later proxy challenge without request pauses resetting the limit", async () => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const page = context.addPage();
    const other = context.addPage();
    await attach(browser);
    for (let i = 0; i < 5; i++) {
      page.session.emit("Fetch.requestPaused", { requestId: "request-1" });
      challenge(page.session, "Proxy");
    }
    challenge(page.session, "Proxy", "request-2");
    challenge(other.session, "Proxy");
    expect(authReplies(page.session)).toEqual([provide(), provide(), provide(), cancel(), cancel(), provide("request-2")]);
    expect(authReplies(other.session)).toEqual([provide()]);
  });

  it("does not count a server challenge against proxy attempts", async () => {
    const browser = new FakeBrowser();
    await attach(browser);
    challenge(browser.root, "Server");
    for (let i = 0; i < 4; i++) challenge(browser.root, "Proxy");
    expect(authReplies(browser.root)).toEqual([cancel(), provide(), provide(), provide(), cancel()]);
  });

  it("detaches idempotently, removes listeners, disables Fetch and stops future discovery", async () => {
    vi.useFakeTimers();
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const page = context.addPage();
    const handle = await attach(browser);
    const detaching = handle.detach();
    expect(handle.detach()).toBe(detaching);
    await detaching;
    await handle.detach();
    expect(page.listenerCount("close")).toBe(0);
    for (const session of [browser.root, page.session]) {
      expect(session.send).toHaveBeenCalledWith("Fetch.disable");
      expect(session.detach).toHaveBeenCalledTimes(1);
      expect(session.listenerCount("Fetch.authRequired")).toBe(0);
      expect(session.listenerCount("Fetch.requestPaused")).toBe(0);
      session.send.mockClear();
      challenge(session, "Proxy");
      session.emit("Fetch.requestPaused", { requestId: "after-detach" });
      expect(session.send).not.toHaveBeenCalled();
    }
    expect(context.listenerCount("page")).toBe(0);
    expect(context.listenerCount("close")).toBe(0);
    context.addPage();
    const later = browser.addContext();
    later.addPage();
    await vi.advanceTimersByTimeAsync(250);
    expect(context.newCDPSession).toHaveBeenCalledTimes(1);
    expect(later.newCDPSession).not.toHaveBeenCalled();
    expect(browser.listenerCount("disconnected")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for a pending page attachment on detach without enabling it afterward", async () => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const handle = await attach(browser);
    let finish!: (session: FakeSession) => void;
    context.newCDPSession.mockImplementationOnce(() => new Promise<FakeSession>((resolve) => { finish = resolve; }));
    const page = context.addPage();
    const detaching = handle.detach();
    finish(page.session);
    await detaching;
    expect(page.session.send).not.toHaveBeenCalledWith("Fetch.enable", enable);
    expect(page.session.detach).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("releases a page session on page close, including already-closed targets (%s)", async (rejectCleanup) => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const page = context.addPage();
    const handle = await attach(browser);
    expect(page.listenerCount("close")).toBe(1);
    expect(page.session.listenerCount("Disconnected")).toBe(0);
    if (rejectCleanup) {
      page.session.send.mockRejectedValueOnce(new Error(credentials.password));
      page.session.detach.mockRejectedValueOnce(new Error(credentials.password));
    }
    page.close();
    await flush();
    expect(page.listenerCount("close")).toBe(0);
    expect(page.session.listenerCount("Fetch.authRequired")).toBe(0);
    expect(page.session.listenerCount("Fetch.requestPaused")).toBe(0);
    expect(page.session.send).toHaveBeenCalledWith("Fetch.disable");
    expect(page.session.detach).toHaveBeenCalledTimes(1);
    page.session.send.mockClear();
    challenge(page.session, "Proxy");
    page.session.emit("Fetch.requestPaused", { requestId: "after-close" });
    expect(page.session.send).not.toHaveBeenCalled();
    context.emit("page", page);
    await flush();
    expect(context.newCDPSession).toHaveBeenCalledTimes(1);
    await handle.detach();
    expect(page.session.detach).toHaveBeenCalledTimes(1);
  });

  it("releases all sessions on context close without page or internal CDP close events", async () => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const pages = [context.addPage(), context.addPage()];
    const survivor = browser.addContext().addPage();
    const handle = await attach(browser);
    browser.openContexts.splice(0, 1);
    context.emit("close");
    await flush();
    expect(context.listenerCount("page")).toBe(0);
    expect(context.listenerCount("close")).toBe(0);
    for (const page of pages) {
      expect(page.listenerCount("close")).toBe(0);
      expect(page.session.listenerCount("Fetch.authRequired")).toBe(0);
      expect(page.session.listenerCount("Fetch.requestPaused")).toBe(0);
      expect(page.session.send).toHaveBeenCalledWith("Fetch.disable");
      expect(page.session.detach).toHaveBeenCalledTimes(1);
      page.close();
    }
    expect(survivor.session.detach).not.toHaveBeenCalled();
    challenge(survivor.session, "Proxy");
    expect(authReplies(survivor.session)).toEqual([provide()]);
    await handle.detach();
    for (const page of pages) expect(page.session.detach).toHaveBeenCalledTimes(1);
  });

  it("waits for a page-close detach that is already in flight", async () => {
    const browser = new FakeBrowser();
    const page = browser.addContext().addPage();
    const handle = await attach(browser);
    let finish!: () => void;
    page.session.detach.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    page.close();
    await flush();
    let done = false;
    const detaching = handle.detach().then(() => { done = true; });
    await flush();
    expect(done).toBe(false);
    finish();
    await detaching;
    expect(page.session.detach).toHaveBeenCalledTimes(1);
  });

  it.each(["page", "context"])("releases a session acquired after its %s closed without enabling Fetch", async (closed) => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const handle = await attach(browser);
    let finish!: (session: FakeSession) => void;
    context.newCDPSession.mockImplementationOnce(() => new Promise<FakeSession>((resolve) => { finish = resolve; }));
    const page = context.addPage();
    if (closed === "page") page.close();
    else {
      browser.openContexts.splice(0);
      context.emit("close");
    }
    finish(page.session);
    await flush();
    expect(page.session.send).not.toHaveBeenCalledWith("Fetch.enable", enable);
    expect(page.session.detach).toHaveBeenCalledTimes(1);
    expect(page.session.listenerCount("Fetch.authRequired")).toBe(0);
    expect(page.listenerCount("close")).toBe(0);
    await handle.detach();
    expect(page.session.detach).toHaveBeenCalledTimes(1);
  });

  it("keeps only an unreferenced context-discovery timer and clears it on detach", async () => {
    vi.useFakeTimers();
    const intervals = vi.spyOn(globalThis, "setInterval");
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const handle = await attach(browser);
    expect(intervals).toHaveBeenCalledTimes(1);
    const timer = intervals.mock.results[0]!.value as ReturnType<typeof setInterval>;
    expect(timer.hasRef()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    const page = context.addPage();
    await flush();
    expect(page.session.send).toHaveBeenCalledWith("Fetch.enable", enable);
    await handle.detach();
    expect(vi.getTimerCount()).toBe(0);
    const later = browser.addContext();
    later.addPage();
    await vi.advanceTimersByTimeAsync(500);
    expect(later.newCDPSession).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up automatically on browser disconnect", async () => {
    vi.useFakeTimers();
    const browser = new FakeBrowser();
    browser.addContext().addPage();
    await attach(browser);
    browser.emit("disconnected");
    await flush();
    expect(browser.root.listenerCount("Fetch.authRequired")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["browser-session", "targets", "page-session", "enable"])("sanitizes %s startup failures and releases acquired sessions", async (stage) => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    const page = context.addPage();
    const raw = new Error(`transport included ${credentials.password}`);
    if (stage === "browser-session") browser.newBrowserCDPSession.mockRejectedValueOnce(raw);
    if (stage === "targets") browser.root.send.mockRejectedValueOnce(raw);
    if (stage === "page-session") context.newCDPSession.mockRejectedValueOnce(raw);
    if (stage === "enable") page.session.send.mockRejectedValueOnce(raw);
    let error: unknown;
    try { await attach(browser); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Could not attach proxy authentication");
    expect((error as Error).stack).not.toContain(credentials.password);
    expect(error).not.toHaveProperty("cause");
    expect(context.listenerCount("page")).toBe(0);
    if (stage !== "browser-session") expect(browser.root.detach).toHaveBeenCalledTimes(1);
    if (stage === "enable") expect(page.session.detach).toHaveBeenCalledTimes(1);
  });

  it("contains synchronous and asynchronous event failures without logging credentials", async () => {
    const browser = new FakeBrowser();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const warningLog = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handle = await attach(browser);
    browser.root.send.mockImplementationOnce(() => { throw new Error(credentials.password); });
    expect(() => challenge(browser.root, "Proxy")).not.toThrow();
    browser.root.send.mockRejectedValueOnce(new Error(credentials.password));
    browser.root.emit("Fetch.requestPaused", { requestId: "failed-send" });
    await flush();
    browser.root.send.mockRejectedValueOnce(new Error(credentials.password));
    browser.root.detach.mockRejectedValueOnce(new Error(credentials.password));
    await expect(handle.detach()).resolves.toBeUndefined();
    expect(errorLog).not.toHaveBeenCalled();
    expect(warningLog).not.toHaveBeenCalled();
  });

  it("contains later-page attachment failures without an unhandled credential-bearing error", async () => {
    const browser = new FakeBrowser();
    const context = browser.addContext();
    await attach(browser);
    context.newCDPSession.mockRejectedValueOnce(new Error(credentials.password));
    context.addPage();
    await flush();
    challenge(browser.root, "Proxy");
    expect(authReplies(browser.root)).toEqual([provide()]);
  });
});
