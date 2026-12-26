// A browser that ends or hangs before its first page is open does not hold up what comes after it. Real Chromium; skipped without one,
// and on Windows, which cannot stop a process.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext } from "playwright";
import {
  chromiumExecutableAvailable,
  createOmegaPlaywrightBrowserToolsProvider,
  resolveChromiumExecutablePath,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";

const LIMIT_MS = 4_000;
vi.mock("./browser-start-limit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./browser-start-limit.js")>();
  return { ...actual, firstPageLimit: (end: () => void) => actual.firstPageLimit(end, LIMIT_MS) };
});

const RUNS = process.platform !== "win32" && chromiumExecutableAvailable();
const cleanups: (() => Promise<unknown> | void)[] = [];
let site: Server;
let origin = "";
let contexts: BrowserContext;

beforeAll(async () => {
  site = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<title>Home</title><h1>Home</h1>");
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  if (!RUNS) return;
  const executablePath = resolveChromiumExecutablePath();
  const browser = await chromium.launch(executablePath === undefined ? {} : { executablePath });
  contexts = Object.getPrototypeOf(await browser.newContext()) as BrowserContext;
  await browser.close();
}, 60_000);
afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 30_000);

const browserOf = (provider: OmegaPlaywrightBrowserToolsProvider) =>
  Reflect.get(provider, "browser") as Browser | undefined;
/** The process of a browser that Playwright launched in this test. */
function processOf(browser: Browser): number {
  const own = (
    browser as unknown as {
      _connection: {
        toImpl(object: unknown): { options: { browserProcess: { process: { pid: number } } } };
      };
    }
  )._connection.toImpl(browser);
  return own.options.browserProcess.process.pid;
}
function groupRuns(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}
function newProvider(): OmegaPlaywrightBrowserToolsProvider {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
  cleanups.push(() => provider.close());
  return provider;
}
/** As Playwright does when the browser ends at a certain moment: the next call for a page does not come back. */
function losesTheNextPage(): Promise<void> {
  return new Promise((asked) => {
    vi.spyOn(contexts, "newPage").mockImplementationOnce(() => {
      asked();
      return new Promise<never>(() => undefined);
    });
  });
}

describe.skipIf(!RUNS)("a browser that ends or hangs before its page is open", () => {
  it("lets the call fail when it ends, and the next one starts a new browser", async () => {
    const provider = newProvider();
    const lost = losesTheNextPage();
    const first = provider.open({ url: origin });
    const failed = expect(first).rejects.toThrow("The browser ended before its page was open.");
    await lost;
    process.kill(-processOf(browserOf(provider)!), "SIGKILL");
    await failed;
    expect(await provider.open({ url: origin })).toMatchObject({ title: "Home" });
  }, 30_000);

  it("lets a new tab fail when it ends, and the next call starts a new browser", async () => {
    const provider = newProvider();
    await provider.open({ url: origin });
    const lost = losesTheNextPage();
    const failed = expect(provider.openTab(origin)).rejects.toThrow(
      "The browser ended before its page was open.",
    );
    await lost;
    process.kill(-processOf(browserOf(provider)!), "SIGKILL");
    await failed;
    expect(await provider.open({ url: origin })).toMatchObject({ title: "Home" });
  }, 30_000);

  it("is ended when it hangs and its first page is not open in time, and the next call starts a new one", async () => {
    const provider = newProvider();
    const lost = losesTheNextPage();
    const failed = expect(provider.open({ url: origin })).rejects.toThrow(
      "The browser ended before its page was open.",
    );
    await lost;
    const pid = processOf(browserOf(provider)!);
    process.kill(pid, "SIGSTOP");
    await failed;
    await expect.poll(() => groupRuns(pid), { timeout: 5_000 }).toBe(false);
    expect(await provider.open({ url: origin })).toMatchObject({ title: "Home" });
  }, 40_000);

  it("is left alone once its first page is open", async () => {
    const provider = newProvider();
    await provider.open({ url: origin });
    const pid = processOf(browserOf(provider)!);
    await new Promise((resolve) => setTimeout(resolve, LIMIT_MS + 1_000));
    expect(await provider.open({ url: origin })).toMatchObject({ title: "Home" });
    expect(processOf(browserOf(provider)!)).toBe(pid);
  }, 30_000);
});
