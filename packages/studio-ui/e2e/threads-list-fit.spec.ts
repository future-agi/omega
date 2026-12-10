// The conversation list where a person can see and reach it: Home's "Show conversations" lands the list in view, the open
// filter leaves the results in view at 1440, every control is at least 44 px at 390 with no sideways scroll, an empty
// result under a filter names what is active and offers a way to clear each, and a notice never covers an open dialog.
// Browser evidence against the BUILT `omega dev` and the Studio fixture project (Chromium); not a live-provider run.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

type Box = { x: number; y: number; width: number; height: number };
const overlap = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

describe("the conversation list fits where it opens", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let globex = "";
  beforeAll(async () => {
    ws = await workspace("threads-list-fit");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    const make = async (name: string) => (await dev.api("/studio/v1/threads", { entryId: "wait-answer", name })).id as string;
    globex = await make("Plan for Globex");
    await make("Chat about invoice B-77");
    await make("Plan change for Acme");
    await dev.api(`/studio/v1/threads/${globex}/runs`, { input: { ask: "Which plan?" } });
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const open = async (width: number, height: number, railOpen = false) => {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    if (railOpen) await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    return { page, close: () => watched.context.close() };
  };
  const showFromHome = async (page: Page) => {
    const button = page.locator('[data-testid="home-history"]').first();
    await button.waitFor({ timeout: 30_000 });
    // A person scrolls down to the card, then clicks.
    await page.evaluate(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      for (const el of document.querySelectorAll<HTMLElement>('[data-testid="entries-home"], .home-page, main')) el.scrollTop = el.scrollHeight;
    });
    await button.click();
    await page.waitForSelector('[data-testid="thread-row"]');
    await page.waitForTimeout(500);
  };
  const openList = async (page: Page) => {
    await page.waitForSelector('[data-testid="header-conversations"], [data-testid="threads-rail"]');
    if (await page.locator('[data-testid="threads-rail"][data-open="true"]').count() === 0) {
      if (await page.locator('[data-testid="header-conversations"]').count() > 0) await page.locator('[data-testid="header-conversations"]').click();
      else await page.locator('[data-testid="rail-toggle"]').click();
    }
    await page.waitForSelector('[data-testid="thread-row"]');
  };
  const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

  it("Home's Show conversations opens the list where the person can see it", async () => {
    const { page, close } = await open(1440, 900);
    await showFromHome(page);
    const box = await page.locator('[data-testid="threads-rail"]').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeLessThan(900 - 120);
    await close();
  }, 90_000);

  it("on Home at 1440 the open filter leaves the results in view, not under it", async () => {
    const { page, close } = await open(1440, 900);
    await showFromHome(page);
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.waitForSelector("#thread-filters");
    const panel = (await page.locator("#thread-filters").boundingBox())!;
    const row = (await page.locator('[data-testid="thread-row"]').first().boundingBox())!;
    expect(overlap(panel, row)).toBe(false);
    expect(row.y + row.height).toBeLessThanOrEqual(900);
    expect(row.y).toBeGreaterThanOrEqual(0);
    const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-testid="thread-row"]') !== null, { x: row.x + row.width / 2, y: row.y + row.height / 2 });
    expect(hit).toBe(true);
    await close();
  }, 90_000);

  it("a filtered list says how many of the agent's conversations match, beside the header's total", async () => {
    const { page, close } = await open(1440, 900);
    await showFromHome(page);
    const total = Number.parseInt(await page.locator('[data-testid="rail-count"]').innerText(), 10);
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.locator('[data-testid="thread-status-filter"]').selectOption("waiting");
    await page.waitForTimeout(600);
    expect(await page.locator('[data-testid="thread-page-count"]').innerText() === `1 of ${total} conversations match.`, "the count says one conversation matches").toBe(true);
    await close();
  }, 90_000);

  it("on Home at 390 the open filter leaves a matching result in view", async () => {
    const { page, close } = await open(390, 844);
    await showFromHome(page);
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.locator('[data-testid="thread-status-filter"]').selectOption("waiting");
    await page.waitForTimeout(600);
    const row = (await page.locator('[data-testid="thread-row"]').first().boundingBox())!;
    expect(row.y).toBeGreaterThanOrEqual(0);
    expect(row.y + row.height).toBeLessThanOrEqual(844);
    const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-testid="thread-row"]') !== null, { x: row.x + row.width / 2, y: row.y + row.height / 2 });
    expect(hit).toBe(true);
    await close();
  }, 90_000);

  it("at 390 every control of the header, the list, the filter and the chips is at least 44 px, and nothing scrolls sideways", async () => {
    const { page, close } = await open(390, 844, true);
    const small: string[] = [];
    const wide: string[] = [];
    const measure = async (where: string) => {
      if (!(await fits(page))) wide.push(where);
      const found = await page.evaluate(() => {
        const roots = [...document.querySelectorAll('[data-testid="header"], [data-testid="threads-rail"]')];
        const out: string[] = [];
        for (const root of roots) {
          for (const el of root.querySelectorAll<HTMLElement>("button, input, select, a[href], [role=button]")) {
            const box = el.getBoundingClientRect();
            if (box.width === 0 || box.height === 0 || getComputedStyle(el).visibility === "hidden") continue;
            if (box.width < 44 || box.height < 44) out.push(`${el.dataset.testid ?? el.tagName} ${Math.round(box.width)}x${Math.round(box.height)}`);
          }
        }
        return out;
      });
      small.push(...found.map((item) => `${where}: ${item}`));
    };
    await measure("home");
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(globex)}`);
    await page.waitForSelector('[data-testid="header-conversations"], [data-testid="threads-rail"]');
    await page.waitForTimeout(800);
    await measure("conversation");
    await openList(page);
    await measure("list");
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.locator('[data-testid="thread-status-filter"]').selectOption("waiting");
    await page.waitForTimeout(600);
    await measure("filter");
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.waitForTimeout(300);
    await measure("chips");
    console.log(`390 small: ${JSON.stringify(small)}; wide: ${JSON.stringify(wide)}`);
    expect(wide).toEqual([]);
    expect(small).toEqual([]);
    await close();
  }, 120_000);

  it("an empty result under a filter names what is active and offers Clear search, Clear filters and Clear all", async () => {
    const { page, close } = await open(1440, 900, true);
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(globex)}`);
    await page.waitForSelector('[data-testid="thread-row"]');
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.locator('[data-testid="thread-status-filter"]').selectOption("error");
    await page.waitForSelector('[data-testid="rail-empty"]');
    const empty = page.locator('[data-testid="rail-empty"]');
    expect((await empty.innerText()).includes("Status: Failed"), "the empty list names the status filter").toBe(true);
    expect((await empty.getByRole("button").allInnerTexts()).join("\n") === "Clear filters", "the empty list offers Clear filters alone").toBe(true);
    await page.locator('[data-testid="thread-search"]').fill("zzz-nothing");
    await page.waitForTimeout(800);
    const both = await empty.innerText();
    expect(both.includes("zzz-nothing"), "the empty list names the search").toBe(true);
    expect(both.includes("Status: Failed"), "the empty list names the status filter").toBe(true);
    expect((await empty.getByRole("button").allInnerTexts()).join("\n") === "Clear search\nClear filters\nClear all", "the empty list offers Clear search, Clear filters and Clear all").toBe(true);
    // Each way out reads as its own control: at least 8 px apart, side by side or on its own line.
    const boxes = await Promise.all((await empty.getByRole("button").all()).map(async (button) => (await button.boundingBox())!));
    for (let index = 1; index < boxes.length; index += 1) {
      const before = boxes[index - 1]!;
      const after = boxes[index]!;
      expect(after.x >= before.x + before.width + 8 || after.y >= before.y + before.height + 4).toBe(true);
    }
    await empty.getByRole("button", { name: "Clear all" }).click();
    await page.waitForSelector('[data-testid="thread-row"]');
    expect(await page.locator('[data-testid="thread-search"]').inputValue() === "", "Clear all empties the search box").toBe(true);
    await close();
  }, 90_000);

  it.each([["a conversation", 1440, 900], ["a conversation", 390, 844], ["Home", 1440, 900]])("in %s at %i a rename's notice stays inside the conversation list", async (where, width, height) => {
    const { page, close } = await open(width, height, where !== "Home");
    if (where === "Home") await showFromHome(page);
    else {
      await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(globex)}`);
      await openList(page);
    }
    const rail = page.locator('[data-testid="threads-rail"]').first();
    await rail.locator('[data-testid="thread-row"]').nth(0).locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-rename"]').click();
    await page.locator('[data-testid="thread-rename-field"]').fill(`Renamed in ${where} at ${width}`);
    await page.locator('[data-testid="thread-rename-field"]').press("Enter");
    const notice = rail.locator('[data-testid="rail-notice"]');
    await notice.waitFor();
    // The confirmation says what was done, in the new name's own words.
    expect(await notice.innerText() === `Renamed to “Renamed in ${where} at ${width}”.`, "the notice names the new name").toBe(true);
    const box = (await notice.boundingBox())!;
    const list = (await rail.boundingBox())!;
    console.log(`${where} ${width}: notice ${JSON.stringify(box)} list ${JSON.stringify(list)}`);
    expect(box.x).toBeGreaterThanOrEqual(list.x);
    expect(box.x + box.width).toBeLessThanOrEqual(list.x + list.width);
    expect(box.y).toBeGreaterThanOrEqual(list.y);
    expect(box.y + box.height).toBeLessThanOrEqual(list.y + list.height);
    await close();
  }, 90_000);

  it("at 390 the last conversation's ⋯ menu opens whole inside the window, drawn above the list, every item reachable", async () => {
    const { page, close } = await open(390, 520, true);
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(globex)}`);
    await openList(page);
    await page.evaluate(() => { const body = document.querySelector<HTMLElement>(".rail-body"); if (body !== null) body.scrollTop = body.scrollHeight; });
    await page.locator('[data-testid="thread-row"]').last().locator('[data-testid="thread-menu"]').click();
    await page.waitForSelector('[role="menu"]');
    await page.waitForTimeout(200);
    const seen = await page.evaluate(() => {
      return [...document.querySelectorAll<HTMLElement>('.rail [role="menu"] [role="menuitem"]')].map((item) => {
        const box = item.getBoundingClientRect();
        const inside = box.top >= -0.5 && box.bottom <= window.innerHeight + 0.5 && box.left >= -0.5 && box.right <= window.innerWidth + 0.5;
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('[role="menuitem"]') === item;
        return { id: item.getAttribute("data-testid"), inside, hit };
      });
    });
    console.log(`row menu at 390x520 ${JSON.stringify(seen)}`);
    expect(seen.length).toBeGreaterThan(0);
    for (const item of seen) { expect(item.inside, `${item.id} inside the window`).toBe(true); expect(item.hit, `${item.id} on top`).toBe(true); }
    await close();
  }, 90_000);

  it.each([[1440, 900], [390, 844]])("a notice never covers an open delete dialog at %i", async (width, height) => {
    const { page, close } = await open(width, height, true);
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(globex)}`);
    await openList(page);
    const rows = page.locator('[data-testid="thread-row"]');
    await rows.nth(0).locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-rename"]').click();
    await page.locator('[data-testid="thread-rename-field"]').fill("Renamed for the dialog");
    await page.locator('[data-testid="thread-rename-field"]').press("Enter");
    await page.locator('[data-testid="thread-rename-field"]').waitFor({ state: "detached" });
    await page.waitForTimeout(300);
    await rows.nth(1).locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-delete"]').click();
    await page.waitForSelector('[data-testid="delete-thread"]');
    const dialog = (await page.locator('[data-testid="delete-thread"]').boundingBox())!;
    const notice = page.locator('[data-testid="rail-notice"]');
    const box = (await notice.count()) > 0 && (await notice.isVisible()) ? await notice.boundingBox() : null;
    console.log(`dialog ${JSON.stringify(dialog)} notice ${JSON.stringify(box)}`);
    // The rename's notice is still within its time: it waits while the dialog is open, so nothing competes with the dialog.
    expect(box).toBeNull();
    if (box !== null) {
      expect(overlap(box, dialog)).toBe(false);
      // Nor is it drawn over the dialog's layer: what is on top at the notice's middle is the dialog's backdrop, not the notice.
      const onTop = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-testid="rail-notice"]') !== null, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
      expect(onTop).toBe(false);
    }
    await close();
  }, 90_000);
});
