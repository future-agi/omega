// Share a run, end to end, in Chromium against the BUILT `omega dev` (harness.ts), at 1440x900 and 390x844. Scripted: the
// fixture's keyless function models (deterministic). Every step is made through the page; the run share server is the real one.
//
//   - finish a run, open Share from the turn, read the warning, pick an expiry, create the link, copy it
//   - open the link in a fresh signed-out context: a readable page, no ids, no script, under its own CSP
//   - revoke from the dialog (confirmed in words), reopen the link: "This link has expired or was revoked"
//   - a run that has not finished shows Share disabled with the reason
//   - a server with sharing off says "Sharing is turned off on this server." in the dialog; in Chromium, Firefox and WebKit,
//     with where the keyboard is when the dialog opens, and Esc
//
// Shots go to STUDIO_SHARE_WALK_DIR (default: a walk-share-ui folder under the OS temp directory).

import { mkdirSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const SHOTS = process.env.STUDIO_SHARE_WALK_DIR ?? path.join(tmpdir(), "walk-share-ui");
const WARNING = "Anyone with this link can see this run's input, its answer and its steps, until it expires or you revoke it.";
const QUESTION = "Where is my order A-1001?";
const VIEWPORTS = [{ name: "desktop", width: 1440, height: 900 }, { name: "phone", width: 390, height: 844 }] as const;
/** Share is in the turn's ⋯ (calm rule 14: no new control at rest). */
async function openShare(page: Page): Promise<void> {
  await page.locator('[data-testid="turn-menu"]').last().click();
  await page.locator('[data-testid="turn-action-share"]').click();
  await page.waitForSelector('[data-testid="share-sheet"]');
}
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

describe.each(VIEWPORTS)("Share a run at $name ($width x $height)", ({ name, width, height }) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const shot = async (page: Page, id: string) => { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, `${name}-${id}.png`), fullPage: false }); };

  beforeAll(async () => {
    ws = await workspace(`share-${name}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function answered(question: string, entry = "router") {
    const watched = await watchedContext(browser, { viewport: { width, height }, permissions: ["clipboard-read", "clipboard-write"] });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((id) => { window.location.hash = `#/e/${id}`; }, entry);
    if (entry === "router") {
      await page.waitForSelector('[data-testid="composer-message"]');
      await page.locator('[data-testid="composer-message"]').fill(question);
      await page.keyboard.press("Enter");
    } else {
      await page.waitForSelector('[data-testid="run-submit"]');
      await page.locator('[data-testid="run-submit"]').click();
    }
    return { watched, page };
  }

  it("shares a finished run: warning, expiry, the full link, Copy, a readable signed-out page, then Revoke", async () => {
    const { watched, page } = await answered(QUESTION);
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    const runId = runIdOf(page);
    await shot(page, "01-answered-turn-with-share");
    await openShare(page);
    await page.waitForSelector('[data-testid="share-sheet"]');
    // The dialog has the keyboard, not the button behind it.
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("share-title");
    // The warning is on the screen before any link exists.
    expect(await page.locator('[data-testid="share-warning"]').innerText()).toBe(WARNING);
    expect(await page.locator('[data-testid="share-link"]').count()).toBe(0);
    await shot(page, "02-dialog-warning-and-expiry");
    expect(await page.locator('[data-testid="share-expiry"] option').allInnerTexts()).toEqual(["1 day", "7 days", "30 days", "90 days"]);
    await page.locator('[data-testid="share-expiry"]').selectOption("7");
    await page.locator('[data-testid="share-create"]').click();
    await page.waitForSelector('[data-testid="share-link"]');
    const link = await page.locator('[data-testid="share-link"]').inputValue();
    expect(link).toMatch(new RegExp(`^${dev.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/studio/v1/shared/[A-Za-z0-9_-]{43}$`));
    await page.locator('[data-testid="share-copy"]').click();
    await page.waitForSelector('[data-testid="share-copied"]');
    expect(await page.locator('[data-testid="share-copied"]').innerText()).toBe("Copied");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(link);
    expect(await page.locator('[data-testid="share-link-row"]').count()).toBe(1);
    expect(await page.locator('[data-testid="share-link-row"]').innerText()).toMatch(/Expires/);
    await shot(page, "03-link-created-and-copied");

    // The server's record: 7 days, and the page's link is the server's path joined to the page's origin.
    const status = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/share`);
    expect((Date.parse(status.share.expiresAt) - Date.parse(status.share.createdAt)) / 86_400_000).toBeCloseTo(7, 2);

    // A fresh context: no key, no storage, a browser's Accept.
    const reader = await watchedContext(browser, { viewport: { width, height } });
    const readerPage = await reader.context.newPage();
    const response = await readerPage.goto(link);
    expect(response?.status()).toBe(200);
    expect(response?.headers()["content-type"]).toMatch(/^text\/html/);
    expect(response?.headers()["content-security-policy"]).toMatch(/default-src 'none'/);
    const text = await readerPage.locator("body").innerText();
    expect(text).toContain(QUESTION);
    expect(text).toMatch(/Shared on/);
    expect(text).toMatch(/This link expires on/);
    expect(text).toMatch(/Steps/);
    expect(text).not.toContain(runId);
    expect(text).not.toMatch(/(?:run|trace|thread|session|workflow_run)_[0-9a-f]{8}-|traceId|threadId|runId|"protocol"/);
    expect(await readerPage.locator("script").count()).toBe(0);
    expect(reader.violations, "CSP violations").toEqual([]);
    expect(reader.requests.every((request) => request.authorization === undefined), "the page sent no key").toBe(true);
    await shot(readerPage, "04-public-page");
    await readerPage.locator("details > summary").first().click();
    await shot(readerPage, "05-public-page-step-opened");
    await reader.context.close();

    // Revoke from the dialog, confirmed in words.
    await page.locator('[data-testid="share-revoke"]').click();
    expect(await page.locator('[data-testid="share-revoke-words"]').innerText()).toContain("This link has expired or was revoked");
    await shot(page, "06-revoke-confirmation");
    await page.locator('[data-testid="share-revoke-confirm"]').click();
    await page.waitForSelector('[data-testid="share-none"]');
    expect(await page.locator('[data-testid="share-note"]').innerText()).toMatch(/Link revoked/);
    expect(await page.locator('[data-testid="share-link"]').count()).toBe(0);
    await shot(page, "07-link-revoked");

    const after = await watchedContext(browser, { viewport: { width, height } });
    const afterPage = await after.context.newPage();
    const gone = await afterPage.goto(link);
    expect(gone?.status()).toBe(404);
    expect(await afterPage.locator("body").innerText()).toContain("This link has expired or was revoked");
    await shot(afterPage, "08-revoked-link-page");
    await after.context.close();
    expect(watched.violations, "CSP violations in Studio").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 180_000);

  it("a second link replaces the first and says so", async () => {
    const { watched, page } = await answered("And A-1002?");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await openShare(page);
    await page.locator('[data-testid="share-create"]').click();
    await page.waitForSelector('[data-testid="share-link"]');
    const first = await page.locator('[data-testid="share-link"]').inputValue();
    expect(await page.locator('[data-testid="share-replace-note"]').innerText()).toMatch(/turns the current link off/);
    await page.locator('[data-testid="share-create"]').click();
    await page.waitForFunction((old) => (document.querySelector('[data-testid="share-link"]') as HTMLInputElement | null)?.value !== old, first);
    expect(await page.locator('[data-testid="share-link-row"]').count()).toBe(1);
    expect((await fetch(first)).status).toBe(404);
    await shot(page, "09-second-link-replaces-first");
    await watched.context.close();
  }, 120_000);

  it("a run that has not finished shows Share disabled, with the reason", async () => {
    const { watched, page } = await answered("slow one", "slow-steps");
    await page.waitForSelector('[data-testid="turn"]', { timeout: 30_000 });
    if ((await page.locator('[data-testid="turn"]').first().getAttribute("data-status")) === "succeeded") throw new Error("the slow run finished before the page could be read");
    await page.locator('[data-testid="turn-menu"]').last().click();
    const item = page.locator('[data-testid="turn-action-share"]');
    expect(await item.isDisabled()).toBe(true);
    expect(await item.innerText()).toContain("Share opens when the run finishes.");
    await shot(page, "10-running-run-share-disabled");
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await page.locator('[data-testid="turn-menu"]').last().click();
    expect(await page.locator('[data-testid="turn-action-share"]').isDisabled()).toBe(false);
    await page.keyboard.press("Escape");
    await watched.context.close();
  }, 120_000);
});

describe.each(e2eEngines())("Share on a server with sharing off, in %s", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`share-off-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_SERVE_RUN_SHARE: "off" });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("says Sharing is turned off on this server, with no form and no route not found", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(() => { window.location.hash = "#/e/router"; });
    await page.waitForSelector('[data-testid="composer-message"]');
    await page.locator('[data-testid="composer-message"]').fill(QUESTION);
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await openShare(page);
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe("share-title");
    await page.waitForSelector('[data-testid="share-off"]');
    expect(await page.locator('[data-testid="share-off"]').innerText()).toBe("Sharing is turned off on this server.");
    expect(await page.locator('[data-testid="share-create"]').count()).toBe(0);
    expect(await page.locator("body").innerText()).not.toMatch(/route not found/i);
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `desktop-11-sharing-off-${engine}.png`) });
    await page.keyboard.press("Escape");
    await page.waitForSelector('[data-testid="share-sheet"]', { state: "detached" });
    await watched.context.close();
  }, 120_000);
});
