// The agent page and the conversation list at a phone's width (390 x 844), and the model picker in Run settings at 390 and 1440, against
// the BUILT `omega dev` and the Studio fixture project (Chromium). Browser evidence of layout: nothing scrolls sideways in
// the states a person reaches (also with a wide fallback monospace face, as a machine without the preferred faces draws
// it), the model picker shows the whole name of the model it names, and the open conversation filter leaves the results
// at least as much of the drawer as it takes itself.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, showOptional } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("phone layout", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace("phone-layout");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    for (let index = 1; index <= 9; index += 1) await dev.api("/studio/v1/threads", { entryId: "support-tools", name: `Conversation ${index}` });
    await dev.api("/studio/v1/threads", { entryId: "support-tools", name: "A conversation about the refund of order A-1001-with-a-name-that-never-breaks-and-runs-far-past-a-phone" });
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const open = async (width: number, height: number, hash = "#/e/support-tools") => {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { page, watched };
  };
  /** The elements whose box reaches past the window (screen-reader-only text is clipped to 1 px and is not drawn). */
  const beyondWindow = (page: Page) => page.evaluate(() => {
    const width = window.innerWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > width) out.push(`page scrollWidth ${document.documentElement.scrollWidth} > ${width}`);
    const story = document.querySelector(".story-scroll");
    if (story !== null && story.scrollWidth > story.clientWidth) out.push(`story scrolls sideways ${story.scrollWidth} > ${story.clientWidth}`);
    for (const element of document.querySelectorAll<HTMLElement>("body *")) {
      if (element.closest(".sr-only") !== null) { const q = element.getBoundingClientRect(); if (q.right + window.scrollX > width + 0.5) out.push(`SR ${element.tagName}.${element.className} right ${Math.round(q.right)} [${element.dataset.testid ?? ""}]`); continue; }
      const box = element.getBoundingClientRect();
      if ((box.width > 0 || box.height > 0) && box.right + window.scrollX > width + 0.5) out.push(`${element.tagName}.${element.className}[${element.dataset.testid ?? ""}] right ${Math.round(box.right + window.scrollX)}`);
    }
    return out.slice(0, 12);
  });
  const wideFaces = (page: Page) => page.evaluate(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync("code, kbd, pre, .value, .json-field, .value-text { font-family: 'FreeMono', monospace !important; font-size: 15px !important }");
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });

  it("the agent page does not scroll sideways at 390: empty, filled, a failed turn beside a waiting one, also with a wide monospace face", async () => {
    const { page, watched } = await open(390, 844);
    expect(await beyondWindow(page), "empty").toEqual([]);
    await page.locator(S.field("/note")).fill("Customer asked for a refund of order A-1001, with a long note that goes on and on without a break.");
    await page.locator(S.field("/file")).fill("a-very-long-file-name-that-does-not-wrap-at-all-calm-1.txt");
    await showOptional(page);
    await page.locator(S.field("/failSync")).check();
    expect(await beyondWindow(page), "filled").toEqual([]);
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').waitFor({ timeout: 30_000 });
    await page.keyboard.type("anote");
    await page.locator('[data-testid="decision"] [data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="failure-card"] [data-testid="retry-plan"]').waitFor({ timeout: 30_000 });
    await page.locator('[data-testid="failure-given-toggle"]').click();
    await page.locator('[data-testid="composer-edit"]').click();
    await page.locator(S.field("/file")).fill("calm-2.txt");
    await page.locator(S.field("/failSync")).uncheck();
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="turn"][data-turn="2"] [data-testid="decision"]').waitFor({ timeout: 30_000 });
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      expect(await beyondWindow(page), `turn 1 failed, turn 2 waiting (${scheme})`).toEqual([]);
      await wideFaces(page);
      expect(await beyondWindow(page), `turn 1 failed, turn 2 waiting, wide faces (${scheme})`).toEqual([]);
    }
    expect(watched.violations, "CSP violations").toEqual([]);
    await watched.context.close();
  }, 120_000);

  it("the conversation list opens inside the window at 390, also for a name that never breaks", async () => {
    const { page, watched } = await open(390, 844);
    await page.locator('[data-testid="header-conversations"]').click();
    await page.waitForSelector('[data-testid="thread-row"]');
    expect(await beyondWindow(page), "the list").toEqual([]);
    expect(await page.evaluate(() => window.scrollX), "the page has not moved sideways").toBe(0);
    await watched.context.close();
  }, 60_000);

  for (const width of [1440, 390] as const) {
    it(`the model picker shows the whole name of the model it names at ${width}`, async () => {
      const { page, watched } = await open(width, width === 390 ? 844 : 900);
      // The model is chosen in the composer's Run settings.
      await page.locator('[data-testid="run-settings-open"]').click();
      await page.locator('[data-testid="run-options-sheet"]').waitFor();
      const picker = page.locator('[data-testid="run-options-sheet"] [data-testid="model-picker"]');
      await picker.waitFor();
      const fit = await picker.evaluate((select: HTMLSelectElement) => {
        const style = getComputedStyle(select);
        const canvas = document.createElement("canvas").getContext("2d")!;
        canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const text = select.selectedOptions[0]?.text ?? "";
        const box = select.getBoundingClientRect();
        // The room for the words: the box less its padding and borders. Studio draws the arrow itself, inside the right padding (studio.css).
        const arrow = style.appearance === "none" && parseFloat(style.paddingRight) >= 20 ? 0 : 20;
        const room = box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth) - arrow;
        return { need: Math.ceil(canvas.measureText(text).width), room: Math.floor(room), right: Math.round(box.right), window: window.innerWidth };
      });
      expect(fit.right, "inside the window").toBeLessThanOrEqual(fit.window);
      expect(fit.room, `model-picker: needs ${fit.need}px`).toBeGreaterThanOrEqual(fit.need);
      if (width === 390) expect(await beyondWindow(page), "the page with Run settings open").toEqual([]);
      await watched.context.close();
    }, 60_000);
  }

  it("at 390 the open filter leaves the results at least as much of the drawer as it takes, with nine conversations listed", async () => {
    const { page, watched } = await open(390, 844);
    await page.locator('[data-testid="header-conversations"]').click();
    await page.waitForSelector('[data-testid="thread-row"]');
    await page.locator('[data-testid="thread-filter-toggle"]').click();
    await page.waitForTimeout(400);
    const share = await page.evaluate(() => {
      const rail = document.querySelector('[data-testid="threads-rail"]')!.getBoundingClientRect();
      const filters = document.querySelector(".rail-filters")!.getBoundingClientRect();
      const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="thread-row"]')].map((row) => row.getBoundingClientRect());
      const first = rows[0]!;
      const seen = rows.filter((row) => row.top >= filters.bottom && row.bottom <= window.innerHeight).length;
      return { railHeight: rail.height, filterHeight: filters.height, below: window.innerHeight - filters.bottom, firstTop: first.top, seen };
    });
    expect(share.below, `results get ${Math.round(share.below)}px under a filter of ${Math.round(share.filterHeight)}px`).toBeGreaterThanOrEqual(share.filterHeight);
    expect(share.seen, "rows fully in view under the filter").toBeGreaterThanOrEqual(5);
    expect(await beyondWindow(page), "the open filter").toEqual([]);
    await watched.context.close();
  }, 60_000);
});
