// The story on a phone (390 x 844) against the BUILT `omega dev` and the Studio fixture (scripted `state-edit` entry;
// keyless; loopback only): the composer is one line while the person reads (the History view open, or the story scrolled
// up from its end) and does not take focus when the page opens, and what the page scrolls to after Continue (the
// continued turn and its "State changed" line) lands below the bars at the top of the page, never under them. At 1440
// the composer is the full box it was, and the page still opens with the box ready to type in.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
const VIEWPORT = (process.env.STUDIO_E2E_VIEWPORT ?? "390x844").split("x").map(Number) as [number, number];
const PHONE = VIEWPORT[0] < 600;

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

/** The bottom of the bars over the story (the header, and the Now at strip on a phone). */
const barsBottom = (page: Page) => page.evaluate(() => Math.max(0, ...['[data-testid="header"]', '[data-testid="now-at-strip"]']
  .flatMap((selector) => [...document.querySelectorAll<HTMLElement>(selector)])
  .filter((element) => element.getClientRects().length > 0)
  .map((element) => element.getBoundingClientRect().bottom)));

/** What covers `target`'s top left corner, or "" when it is the target itself that shows there. */
const coveredAt = (target: Locator) => target.evaluate((element) => {
  const box = element.getBoundingClientRect();
  const top = document.elementFromPoint(box.left + 2, box.top + 2);
  return element.contains(top) ? "" : `${top?.tagName ?? "nothing"}.${top?.className ?? ""}`;
});

const composerFocused = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-testid="input-editor"]') != null);

async function height(target: Locator): Promise<number> {
  const box = await target.boundingBox();
  return box === null ? 0 : box.height;
}

describe(`The story at ${VIEWPORT.join("x")}: a one-line composer while reading, and nothing scrolled under the top bars`, () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("story-phone-sticky");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("reads history with a one-line composer, and Continue's turn and its State changed line land below the bars", async () => {
    const watched = await watchedContext(browser, { viewport: { width: VIEWPORT[0], height: VIEWPORT[1] }, ...(PHONE ? { hasTouch: true, isMobile: true } : {}) });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(HOME_READY).waitFor();
      await page.locator('[data-testid="entry-row"][data-entry-id="state-edit"]').click();
      await page.locator('[data-testid="entry-view"][data-entry-id="state-edit"]').waitFor();
      const composer = page.getByTestId("input-editor");
      await composer.waitFor();
      const message = page.getByTestId("composer-message");
      await message.waitFor();
      await page.waitForTimeout(300);
      // On a phone the box does not open the keyboard by itself; on a desktop it is ready to type in.
      expect.soft(await composerFocused(page), "the composer takes focus as the page opens").toBe(!PHONE);
      if (PHONE) {
        expect.soft(await message.evaluate((element) => parseFloat(getComputedStyle(element).fontSize)), "the box's text is 16 px (no zoom on focus)").toBeGreaterThanOrEqual(16);
      }

      await message.fill("Write the notes.");
      await page.keyboard.press("Enter");
      const turn = page.locator('[data-testid="turn"][data-turn="1"][data-status="succeeded"]');
      await turn.waitFor({ timeout: 30_000 });
      const parentId = (await turn.getAttribute("data-run-id"))!;
      const full = await height(composer);

      // Reading the conversation's history: the composer is one line.
      // The History view: in the header's Story / Map / History below 1280 px, beside the map above it.
      await page.getByTestId(PHONE ? "history-open" : "map-history-tab").click();
      await page.getByRole("dialog", { name: "Thread state history", exact: true }).waitFor();
      await page.waitForTimeout(300);
      if (PHONE) {
        const reading = await composer.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const top = document.elementFromPoint(box.left + box.width / 2, box.top + Math.min(box.height / 2, 10));
          return element.contains(top) ? box.height : 0;
        });
        expect.soft(reading, `composer height while History is open (was ${full})`).toBeLessThanOrEqual(64);
      }
      const history = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await history.getByRole("button", { name: "Close", exact: true }).click();
      await history.waitFor({ state: "detached" });

      // Fork with an edit, then Continue.
      await turn.getByTestId("turn-menu").click();
      await turn.getByRole("menuitem", { name: "Edit state", exact: true }).click();
      const drawer = page.getByRole("dialog", { name: "Edit state", exact: true });
      await drawer.waitFor();
      const content = drawer.getByTestId("state-field-content");
      await content.waitFor();
      await content.fill("Edited by hand");
      await drawer.getByTestId("edit-state-save").click();
      await drawer.getByTestId("edit-state-result").waitFor();
      await drawer.getByTestId("edit-state-continue").click();
      await expect.poll(() => runIdOf(page)).not.toBe(parentId);
      const forkId = runIdOf(page);
      const fork = page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`);
      await fork.waitFor({ timeout: 30_000 });
      await drawer.waitFor({ state: "detached" });
      const changed = fork.getByTestId("state-changed").first();
      await changed.waitFor();
      await page.waitForTimeout(600);

      // The page itself never scrolls the bars away, and what Continue showed is below them.
      expect.soft(await page.evaluate(() => [window.scrollY, document.scrollingElement?.scrollTop ?? 0]), "the page itself is not scrolled").toEqual([0, 0]);
      const bars = await barsBottom(page);
      const scrolled = await page.evaluate(() => {
        const out: string[] = [];
        for (let element = document.querySelector<HTMLElement>('[data-testid="story"]'); element !== null; element = element.parentElement) {
          if (element.scrollTop > 0 && !element.matches(".story-scroll")) out.push(`${element.tagName}.${element.className} ${element.scrollTop}`);
        }
        return out;
      });
      expect.soft(scrolled, "no box around the story is scrolled (the bars stay put)").toEqual([]);
      // Where Continue left the story: its State changed line is on screen, between the bars and the composer.
      const shown = (await changed.boundingBox())!;
      const composerTop = (await composer.boundingBox())!.y;
      expect.soft([Math.round(shown.y), Math.round(shown.y + shown.height)], `the State changed line after Continue, between the bars (${bars}) and the composer (${composerTop})`)
        .toSatisfy(([top, bottom]: number[]) => top! >= bars - 0.5 && bottom! <= composerTop + 0.5);
      // Showing a target in the story leaves it below the bars.
      await changed.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(200);
      expect.soft(await coveredAt(changed), "what covers the State changed line's top once shown").toBe("");
      await fork.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await page.waitForTimeout(200);
      expect.soft(await coveredAt(fork.locator(".turn-label")), "what covers the continued turn's label once shown").toBe("");
      expect.soft(await barsBottom(page), "the bars did not move").toBe(bars);

      // The page opened again on this conversation: the last turn's label, wherever it is, is under nothing.
      await page.reload();
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"] .turn-label`).waitFor({ timeout: 30_000 });
      await page.waitForTimeout(800);
      const label = page.locator(`[data-testid="turn"][data-run-id="${forkId}"] .turn-label`);
      await label.evaluate((element) => element.scrollIntoView({ block: "nearest" }));
      await page.waitForTimeout(200);
      expect.soft(await coveredAt(label), "what covers the last turn's label").toBe("");

      // Scrolled up from the end: the composer is one line, and a tap on it opens it again.
      if (PHONE) {
        await page.locator(".story-scroll").evaluate((element) => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
        await page.mouse.wheel(0, -400);
        await page.waitForTimeout(400);
        expect.soft(await height(composer), `composer height while scrolled up (was ${full})`).toBeLessThanOrEqual(64);
        const line = await composer.locator(".composer-message, .json-field, .composer-summary").first().evaluate((element) => {
          const style = getComputedStyle(element);
          return [Math.round(element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)), Math.round(parseFloat(style.lineHeight))];
        });
        expect.soft(line[0], `the folded box shows one whole line (${line[1]} px), no part of the next`).toBe(line[1]);
        await composer.getByTestId("composer-message").click();
        await expect.poll(() => height(composer), { message: "the composer opens again on a tap" }).toBeGreaterThan(64);
        expect(await composerFocused(page), "the tapped box has focus").toBe(true);
      } else {
        expect(await height(composer), "desktop composer is the full box").toBeGreaterThan(64);
      }
      clean(watched);
    } finally {
      await watched.context.close();
    }
  }, 180_000);
});
