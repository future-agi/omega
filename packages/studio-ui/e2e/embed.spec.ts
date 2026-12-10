// Studio framed by a host (omega-embed/1), end to end, in Chromium, Firefox and WebKit (Playwright 1.60.0):
// the BUILT `omega dev --embed-origin <host>` on a copy of the Studio fixture project, and a stand-in host
// page (embed-host.ts) on a second loopback origin that opens the "Open in Future AGI" link omega dev printed.
// The only fake is the model: the fixture's `router` entry uses a deterministic function model.
// Negative control: the same host page on an origin omega dev did not name must not get a working frame.

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Frame, Page } from "playwright";
import { openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { startEmbedHost, type EmbedHost } from "./embed-host.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const QUESTION = { question: "Which lane?" };
type Logged = { type?: string; state?: string; path?: string; protocol?: string; ignored?: string };

const embedLog = (page: Page) => page.evaluate(() => (window as unknown as { __embedLog: Logged[] }).__embedLog);
const heard = async (page: Page) => (await embedLog(page)).filter((item) => item.ignored === undefined);
const waitForGateMessage = (page: Page, state: string, timeout = 30_000) => page.waitForFunction(
  (wanted) => (window as unknown as { __embedLog: Logged[] }).__embedLog.some((item) => item.type === "embed.gate" && item.state === wanted),
  state, { timeout });

async function studioFrame(page: Page, studioUrl: string): Promise<Frame> {
  for (let waited = 0; waited < 15_000; waited += 100) {
    const frame = page.frames().find((item) => item.url().startsWith(`${studioUrl}/`));
    if (frame !== undefined) return frame;
    await page.waitForTimeout(100);
  }
  throw new Error("the Studio frame never appeared");
}
// Page objects read the DOM through methods a Frame has too (locator, evaluate, waitForSelector, waitForFunction).
const asPage = (frame: Frame) => frame as unknown as Page;

function expectClean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

describe.each(e2eEngines())("Studio framed by a host in %s (built omega dev --embed-origin; router uses a deterministic function model)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let host: EmbedHost;
  let stranger: EmbedHost;
  let link = "";
  let printed = "";

  beforeAll(async () => {
    ws = await workspace(`embed-${engine}`);
    host = await startEmbedHost();
    stranger = await startEmbedHost();
    dev = await startDev(ws.project, ws.env, 0, ["--embed-origin", host.origin]);
    printed = /^Open in Future AGI: (\S+)$/m.exec(dev.stdout())?.[1] ?? "";
    link = printed.replace("&t=<key>", `&t=${dev.token}`); // a pipe is not a terminal: the printed link shows <key>
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    killAllDevServers();
    await host?.close();
    await stranger?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("omega dev prints the Future AGI link for the named origin only", () => {
    expect(printed).toBe(`${host.origin}/dashboard/studio#connect=${dev.url}&t=<key>`);
    expect(dev.stdout()).not.toContain(stranger.origin);
  });

  it("frames Studio from that link, hands the key over postMessage, and runs the scripted workflow inside the frame", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    const parentToStudio: string[] = [];
    watched.context.on("request", (request) => {
      if (request.frame() === page.mainFrame() && request.url().startsWith(dev.url)) parentToStudio.push(request.url());
    });
    await page.goto(link);
    await waitForGateMessage(page, "ready");
    const frame = await studioFrame(page, dev.url);
    await frame.waitForSelector(S.entriesHome);
    const messages = await heard(page);
    expect(messages[0]).toEqual({ type: "embed.hello", protocol: "omega-embed/1" });
    expect(await page.evaluate(() => (window as unknown as { __keysSent: number }).__keysSent)).toBe(1);
    // The host took the fragment out; the key is in no URL, no host storage, and only ever a header.
    expect(page.url()).toBe(`${host.origin}/dashboard/studio`);
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage }))).not.toContain(dev.token);
    expect(frame.url().startsWith(`${dev.url}/?embed=1`)).toBe(true);
    expect(frame.url()).not.toContain(dev.token);
    expect(await frame.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(dev.token);
    const api = watched.requests.filter((item) => item.url.startsWith(`${dev.url}/studio/v1/`));
    expect(api.length).toBeGreaterThan(1);
    expect(api.every((item) => item.authorization === `Bearer ${dev.token}`)).toBe(true);
    expect(watched.requests.some((item) => item.url.includes(dev.token))).toBe(false);
    expect(host.requests.every((item) => !item.includes(dev.token))).toBe(true);
    // The host's theme and brand: dark from the host, and the host carries the brand.
    await frame.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    expect(await frame.locator('[data-testid="brand"]').count()).toBe(0);
    expect(await frame.locator('[data-testid="header"]').getAttribute("data-embedded")).toBe("true");

    await openEntry(asPage(frame), "router");
    await startRun(asPage(frame), QUESTION);
    await waitForRunStatus(asPage(frame), "succeeded");
    const runId = new URLSearchParams(new URL(frame.url()).hash.split("?")[1] ?? "").get("run") ?? "";
    expect(runId).not.toBe("");
    // The host heard the route the frame shows (a run moves the page to its thread): `#/t/<thread>?run=<id>`.
    const shown = new URL(frame.url()).hash.slice(1);
    expect(shown).toMatch(new RegExp(`^/t/[^?]+\\?run=${runId}$`));
    await page.waitForFunction((path) => (window as unknown as { __embedLog: Logged[] }).__embedLog
      .some((item) => item.type === "embed.route" && item.path === path), shown);
    // The run the frame shows is one omega dev itself lists, finished.
    const listed = (await dev.api<{ runs: Array<{ id: string; status: string; entryId: string | null }> }>("/studio/v1/runs")).runs;
    expect(listed.find((run) => run.id === runId)).toMatchObject({ status: "succeeded", entryId: "router" });

    // The host moves the page and its theme.
    await page.evaluate(() => (window as unknown as { __post(message: unknown): void }).__post({ type: "embed.navigate", path: "/" }));
    await frame.waitForSelector(S.entriesHome);
    expect(new URL(frame.url()).hash).toBe("#/");
    await page.evaluate(() => (window as unknown as { __post(message: unknown): void }).__post({ type: "embed.theme", mode: "light" }));
    await frame.waitForFunction(() => document.documentElement.dataset.theme === "light");
    expect(parentToStudio, "the host page itself never calls Studio").toEqual([]);
    expectClean(watched);
    await watched.context.close();
  }, 120_000);

  it("keeps the key in memory only: after a reload the framed page asks its host again, and a fresh host link reconnects it", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(link);
    await waitForGateMessage(page, "ready");
    const frame = await studioFrame(page, dev.url);
    await frame.waitForSelector(S.entriesHome);
    expect(await frame.evaluate(() => JSON.stringify({ ...sessionStorage }) + JSON.stringify({ ...localStorage }))).not.toContain(dev.token);
    // The host dropped the key (its fragment is gone): the reloaded frame holds none and says so.
    await page.reload();
    await waitForGateMessage(page, "needs-key");
    expect(await page.evaluate(() => (window as unknown as { __keysSent: number }).__keysSent)).toBe(0);
    const reloaded = await studioFrame(page, dev.url);
    await reloaded.waitForSelector(`${S.gate}[data-gate="no-token"]`);
    // The genuine host link again: the host hands the key over and the frame is ready.
    await page.goto("about:blank");
    await page.goto(link);
    await waitForGateMessage(page, "ready");
    expect(await page.evaluate(() => (window as unknown as { __keysSent: number }).__keysSent)).toBe(1);
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("never uses a key an earlier standalone visit left in this tab, and removes it", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    // Standalone Studio in this tab keeps its key in the tab's sessionStorage for Studio's origin.
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    expect(await page.evaluate(() => JSON.stringify({ ...sessionStorage }))).toContain(dev.token);
    // The same tab then opens the host page, which holds the key back: the framed page (same origin, same tab) must
    // not pick the left-over key up.
    await page.goto(link.replace("/dashboard/studio#", "/dashboard/studio?hold=1#"));
    await waitForGateMessage(page, "needs-key");
    const frame = await studioFrame(page, dev.url);
    await frame.waitForSelector(`${S.gate}[data-gate="no-token"]`);
    expect(await frame.evaluate(() => JSON.stringify({ ...sessionStorage }))).not.toContain(dev.token);
    await watched.context.close();
  }, 90_000);

  it("ignores the key when another origin's window posts it, and takes the same key from its host", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(link.replace("/dashboard/studio#", "/dashboard/studio?hold=1#"));
    await waitForGateMessage(page, "needs-key");
    const frame = await studioFrame(page, dev.url);
    await frame.waitForSelector(`${S.gate}[data-gate="no-token"]`);
    await page.evaluate(([origin, token]) => {
      const sibling = document.createElement("iframe");
      sibling.src = `${origin}/sender#${token}`;
      sibling.style.display = "none";
      document.body.append(sibling);
    }, [stranger.origin, dev.token] as const);
    await page.waitForFunction((origin) => [...document.querySelectorAll("iframe")].some((item) => item.src.startsWith(origin)), stranger.origin);
    const sender = await (async () => {
      for (let waited = 0; waited < 10_000; waited += 100) {
        const found = page.frames().find((item) => item.url().startsWith(`${stranger.origin}/sender`));
        if (found !== undefined && await found.title() === "sent") return found;
        await page.waitForTimeout(100);
      }
      throw new Error("the sender frame never posted");
    })();
    expect(await sender.title()).toBe("sent");
    await page.waitForTimeout(1_500);
    expect(await frame.locator(S.gate).getAttribute("data-gate")).toBe("no-token");
    expect((await heard(page)).some((item) => item.type === "embed.gate" && item.state === "ready")).toBe(false);
    expect(await page.evaluate(() => (window as unknown as { __sendKey(): boolean }).__sendKey())).toBe(true);
    await waitForGateMessage(page, "ready");
    await frame.waitForSelector(S.entriesHome);
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("fake-detector: a host on an origin omega dev did not name gets no Studio and no hello; the browser reports frame-ancestors", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    const consoleLines: string[] = [];
    page.on("console", (message) => consoleLines.push(message.text()));
    const studioResponses: Array<{ url: string; csp: string | undefined; frameOptions: string | undefined }> = [];
    watched.context.on("response", (response) => {
      if (response.url().startsWith(`${dev.url}/?embed=1`)) {
        const headers = response.headers();
        studioResponses.push({ url: response.url(), csp: headers["content-security-policy"], frameOptions: headers["x-frame-options"] });
      }
    });
    await page.goto(link.replace(host.origin, stranger.origin));
    await page.waitForTimeout(4_000);
    // Served (so the refusal is the browser's, by the page's own CSP), named host only, never rendered.
    expect(studioResponses.length).toBeGreaterThan(0);
    expect(studioResponses[0]!.csp).toContain(`frame-ancestors ${host.origin}`);
    expect(studioResponses[0]!.csp).not.toContain(stranger.origin);
    expect(await heard(page), "messages from the frame").toEqual([]);
    const frame = page.frames().find((item) => item !== page.mainFrame());
    const rendered = frame === undefined ? false : await frame.evaluate(() => document.querySelector('[data-testid="studio"]') !== null).catch(() => false);
    expect(rendered).toBe(false);
    expect(watched.requests.filter((item) => item.url.startsWith(`${dev.url}/studio/v1/`))).toEqual([]);
    const reported = [...consoleLines, ...watched.violations].filter((line) => /frame-ancestors|ancestor/i.test(line));
    expect(reported.length, `console: ${consoleLines.join(" | ")}`).toBeGreaterThan(0);
    await watched.context.close();
  }, 90_000);

  it("screenshots the framed page at 1280 and 390, light and dark", async () => {
    if (engine !== "chromium") return;
    const dir = path.join(artifactsDir(), "embed");
    mkdirSync(dir, { recursive: true });
    for (const width of [1280, 390]) {
      const watched = await watchedContext(browser, { viewport: { width, height: width === 390 ? 844 : 800 } });
      const page = await watched.context.newPage();
      await page.goto(link);
      await waitForGateMessage(page, "ready");
      const frame = await studioFrame(page, dev.url);
      await frame.waitForSelector(S.entriesHome);
      for (const mode of ["light", "dark"] as const) {
        await page.evaluate((next) => (window as unknown as { __post(message: unknown): void }).__post({ type: "embed.theme", mode: next }), mode);
        await frame.waitForFunction((next) => document.documentElement.dataset.theme === next, mode);
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(dir, `studio-embed-${width}-${mode}.png`) });
      }
      expectClean(watched);
      await watched.context.close();
    }
  }, 90_000);
});
