// A browser whose main process hangs (stopped here with SIGSTOP) does not hold up what comes after it: the provider ends the process it
// started itself, and never one that it only attached to. Real Chromium; skipped without one, and on Windows, which cannot stop a process.
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { createInMemoryBrowserArtifactSink } from "@omega/core";
import {
  BROWSER_CLOSE_LIMIT_MS,
  endOfLaunchedProcess,
  watchForSilence,
} from "./browser-close-limit.js";
import {
  chromiumExecutableAvailable,
  createOmegaPlaywrightBrowserToolsProvider,
  resolveChromiumExecutablePath,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";
import { createPlaywrightBrowserSessionProvider } from "./session-provider.js";

const RUNS = process.platform !== "win32" && chromiumExecutableAvailable();
/** The limit, one more question before it, and time for the process to go. */
const IN_TIME_MS = BROWSER_CLOSE_LIMIT_MS + 4_000;
/** Time for the children of an ended browser to go as well. */
const GONE_WITHIN_MS = 5_000;
const cleanups: (() => Promise<unknown> | void)[] = [];
let site: Server;
let origin = "";

beforeAll(async () => {
  site = createServer((request, response) => {
    if (request.url === "/never") return; // an answer that does not come: the call that opens it is still running when the browser hangs
    response.setHeader("content-type", "text/html");
    response.end("<title>Home</title><h1>Home</h1>");
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 30_000);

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
const browserOf = (provider: OmegaPlaywrightBrowserToolsProvider): Browser =>
  Reflect.get(provider, "browser") as Browser;
function groupRuns(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}
/**
 * Nothing of an ended browser runs any more. Its children go a moment after it, which is longer on a busy machine, so this
 * asks again for a few seconds before it says that something is left.
 */
async function expectGone(pid: number): Promise<void> {
  await expect.poll(() => groupRuns(pid), { timeout: GONE_WITHIN_MS, interval: 50 }).toBe(false);
}
function halt(pid: number): void {
  process.kill(pid, "SIGSTOP");
  cleanups.push(() => {
    try {
      process.kill(pid, "SIGCONT");
    } catch {
      /* it has ended, which most of these tests want */
    }
  });
}
async function opened(): Promise<{ provider: OmegaPlaywrightBrowserToolsProvider; pid: number }> {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
  cleanups.push(() => provider.close());
  await provider.open({ url: origin });
  return { provider, pid: processOf(browserOf(provider)) };
}
async function timed<T>(
  work: Promise<T>,
): Promise<{ ms: number; outcome: PromiseSettledResult<T> }> {
  const start = performance.now();
  const [outcome] = await Promise.allSettled([work]);
  return { ms: performance.now() - start, outcome: outcome! };
}

describe.skipIf(!RUNS)("a browser that hangs while it is left", () => {
  it("is ended by close(), with its children, and the next use starts a new one", async () => {
    const { provider, pid } = await opened();
    halt(pid);
    const closed = await timed(provider.close());
    expect(closed.outcome.status).toBe("fulfilled");
    expect(closed.ms).toBeGreaterThan(BROWSER_CLOSE_LIMIT_MS - 100);
    expect(closed.ms).toBeLessThan(IN_TIME_MS);
    await expectGone(pid);

    await provider.open({ url: origin });
    const next = processOf(browserOf(provider));
    expect(next).not.toBe(pid);
    expect(await provider.pageTitle()).toBe("Home");
    // The browser that ended says nothing about the new one, and a healthy one closes at once.
    expect((await timed(provider.close())).ms).toBeLessThan(BROWSER_CLOSE_LIMIT_MS);
    await expectGone(next);
  }, 60_000);

  it("does not hold up shutdown(), also when a login state should be saved or a call still runs", async () => {
    const saved: unknown[] = [];
    for (const persistence of [
      undefined,
      {
        persist: (state: unknown) => {
          saved.push(state);
        },
      },
    ]) {
      const { provider, pid } = await opened();
      const sessions = createPlaywrightBrowserSessionProvider({
        page: provider,
        artifactSink: createInMemoryBrowserArtifactSink(),
        ...(persistence !== undefined ? { persistence } : {}),
      });
      await sessions.ensureOpen("task", {
        protocol: "omega-agent-process-ref/v0",
        id: "proc",
      } as never);
      halt(pid);
      const running = timed(provider.pageText());
      const ended = await timed(sessions.shutdown());
      expect(ended.ms).toBeLessThan(IN_TIME_MS);
      // Nothing to save: the end is a plain one. A login that could not be saved is told.
      if (persistence !== undefined) expect(ended.outcome.status).toBe("rejected");
      else expect(ended.outcome.status).toBe("fulfilled");
      expect((await timed(provider.close())).ms).toBeLessThan(IN_TIME_MS);
      expect((await running).ms).toBeLessThan(2 * IN_TIME_MS);
      await expectGone(pid);
    }
    expect(saved).toEqual([]);
  }, 90_000);

  it("does not hold up a call that is stopped, and the next call gets a new browser", async () => {
    const { provider, pid } = await opened();
    const stop = new AbortController();
    const running = timed(provider.open({ url: `${origin}/never` }, stop.signal));
    await new Promise((resolve) => setTimeout(resolve, 300));
    halt(pid);
    stop.abort(new Error("stopped by the person"));
    const stopped = await running;
    expect(stopped.outcome).toMatchObject({
      status: "rejected",
      reason: { message: "stopped by the person" },
    });
    expect(stopped.ms).toBeLessThan(IN_TIME_MS);
    await expectGone(pid);
    await provider.open({ url: origin });
    expect(processOf(browserOf(provider))).not.toBe(pid);
  }, 60_000);

  it("is not needed for a healthy browser: after a stopped call it goes on in a new tab, with its cookies", async () => {
    const { provider, pid } = await opened();
    await (Reflect.get(provider, "context") as BrowserContext).addCookies([
      { name: "login", value: "kept", url: origin },
    ]);
    const stop = new AbortController();
    const running = timed(provider.open({ url: `${origin}/never` }, stop.signal));
    await new Promise((resolve) => setTimeout(resolve, 300));
    stop.abort(new Error("stopped by the person"));
    expect((await running).outcome).toMatchObject({
      status: "rejected",
      reason: { message: "stopped by the person" },
    });

    await Promise.all([provider.open({ url: origin }), provider.pageText()]);
    expect(await provider.pageTitle()).toBe("Home");
    expect(await provider.listTabs()).toHaveLength(1);
    expect(processOf(browserOf(provider))).toBe(pid);
    expect(await provider.storageState()).toMatchObject({
      cookies: [{ name: "login", value: "kept" }],
    });
  }, 60_000);

  it("does not hold up close() while it is still being started", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "omega-slow-start-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const executablePath = path.join(directory, "never-a-browser");
    await writeFile(executablePath, `#!/bin/sh\necho $$ > "${directory}/pid"\nexec sleep 600\n`, {
      mode: 0o755,
    });
    cleanups.push(async () => {
      try {
        process.kill(Number(await readFile(path.join(directory, "pid"), "utf8")), "SIGKILL");
      } catch {
        /* it has ended */
      }
    });
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true,
      screenshot: false,
      launchOptions: { executablePath },
    });
    const opening = timed(provider.open({ url: origin }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    const closed = await timed(provider.close());
    expect(closed.outcome.status).toBe("fulfilled");
    expect(closed.ms).toBeLessThan(IN_TIME_MS);
    expect((await opening).outcome).toMatchObject({
      status: "rejected",
      reason: { message: "The browser was closed while it was starting." },
    });
  }, 60_000);

  it("is never ended when the provider only attached to it", async () => {
    const reservation = createServer();
    await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
    const { port } = reservation.address() as AddressInfo;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    const profile = await mkdtemp(path.join(tmpdir(), "omega-own-chrome-"));
    cleanups.push(() => rm(profile, { recursive: true, force: true }));
    const executablePath = resolveChromiumExecutablePath();
    const theirs: BrowserContext = await chromium.launchPersistentContext(profile, {
      headless: true,
      args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"],
      ...(executablePath !== undefined ? { executablePath } : {}),
    });
    cleanups.push(() => theirs.close());
    await theirs.pages()[0]!.goto(origin);
    const pid = processOf(theirs.browser()!);

    const provider = createOmegaPlaywrightBrowserToolsProvider({
      cdpEndpoint: `http://127.0.0.1:${port}`,
      screenshot: false,
    });
    await provider.open({ url: `${origin}/?theirs` });
    expect(endOfLaunchedProcess(browserOf(provider))).toBeUndefined();
    halt(pid);
    const closed = await timed(provider.close());
    expect(closed.outcome.status).toBe("fulfilled");
    expect(closed.ms).toBeLessThan(IN_TIME_MS);
    expect(groupRuns(pid)).toBe(true);
    process.kill(pid, "SIGCONT");
    expect(theirs.pages().map((page) => page.url())).toContain(`${origin}/?theirs`);
    expect(await theirs.pages()[0]!.evaluate(() => document.title)).toBe("Home");
  }, 60_000);
});

describe("the question whether a browser still answers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves a slow browser alone and gives up on a silent one", async () => {
    vi.useFakeTimers();
    let asked = 0;
    const slow = {
      cookies: async () => {
        asked += 1;
        await new Promise((resolve) => setTimeout(resolve, BROWSER_CLOSE_LIMIT_MS - 1));
        return [];
      },
    } as unknown as BrowserContext;
    const silent = { cookies: () => new Promise(() => {}) } as unknown as BrowserContext;
    const [slowGone, silentGone] = [vi.fn(), vi.fn()];
    const stops = [
      watchForSilence(() => slow, slowGone),
      watchForSilence(() => silent, silentGone),
    ];
    await vi.advanceTimersByTimeAsync(120_000);
    expect(asked).toBeGreaterThan(10);
    expect(slowGone).not.toHaveBeenCalled();
    expect(silentGone).toHaveBeenCalledTimes(1);
    for (const stop of stops) stop();
    await vi.advanceTimersByTimeAsync(BROWSER_CLOSE_LIMIT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });
});
