// Edit state on a phone (390 px wide) against the BUILT `omega dev` and the Studio fixture (scripted `state-edit` entry;
// keyless; loopback only), from History > the saved point after Draft > Edit state: a long value wraps in its field and
// the field grows to show it, the field in focus sits fully above the sticky "Fork from here / Cancel" bar, also once the
// on-screen keyboard takes the lower half of the screen (simulated as a 390 x 470 viewport), and Edit as JSON wraps the
// long string instead of scrolling it sideways.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const VIEWPORT = (process.env.STUDIO_E2E_VIEWPORT ?? "390x844").split("x").map(Number) as [number, number];
const KEYBOARD_UP = 470;
/** About 340 characters with spaces, as a person would type a long note. */
const LONG_VALUE = Array.from({ length: 4 }, (_, index) =>
  `Line ${index + 1} of the edited note says the shipment waited on dock 14 for nine days`).join(", ");

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

/** Where the field and the sticky bar are, and whether the field shows its whole value without sideways scroll. */
const measure = async (field: Locator, bar: Locator) => field.evaluate((element, barElement) => {
  const box = element.getBoundingClientRect(), barBox = (barElement as HTMLElement).getBoundingClientRect();
  const view = window.visualViewport;
  return {
    focused: element === document.activeElement || element.contains(document.activeElement),
    bottom: Math.round(box.bottom), top: Math.round(box.top), barTop: Math.round(barBox.top),
    viewBottom: Math.round(view === null ? window.innerHeight : view.offsetTop + view.height),
    sideways: element.scrollWidth - element.clientWidth,
    hidden: element.scrollHeight - element.clientHeight
  };
}, await bar.elementHandle());

describe(`Edit state at ${VIEWPORT.join("x")}: long values wrap, and the field in focus stays above the Fork bar`, () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("state-edit-phone-keyboard");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function historyEdit(page: Page): Promise<Locator> {
    await page.goto(dev.link);
    await page.locator(HOME_READY).waitFor();
    await page.locator('[data-testid="entry-row"][data-entry-id="state-edit"]').click();
    await page.locator('[data-testid="entry-view"][data-entry-id="state-edit"]').waitFor();
    await page.getByTestId("composer-message").fill("Write the notes.");
    await page.keyboard.press("Enter");
    await page.locator('[data-testid="turn"][data-turn="1"][data-status="succeeded"]').waitFor({ timeout: 30_000 });
    await page.getByTestId(VIEWPORT[0] < 600 ? "history-open" : "map-history-tab").click();
    const history = page.getByRole("dialog", { name: "Thread state history", exact: true });
    await history.waitFor();
    // The newest saved point that has a next step: the one after Draft, in the middle of the run. Each saved point is one
    // line that opens to its actions, so open that point's line first.
    const point = history.getByTestId("thread-history-checkpoint").filter({ has: page.getByTestId("thread-history-edit-state") }).first();
    await point.locator("summary").click();
    await point.getByTestId("thread-history-edit-state").click();
    await history.getByTestId("state-form").waitFor();
    return history;
  }

  it("wraps and grows a long value, keeps the field in focus above the bar with the keyboard up, and wraps Edit as JSON", async () => {
    const watched = await watchedContext(browser, { viewport: { width: VIEWPORT[0], height: VIEWPORT[1] }, ...(VIEWPORT[0] < 600 ? { hasTouch: true, isMobile: true } : {}) });
    try {
      const page = await watched.context.newPage();
      const history = await historyEdit(page);
      const bar = history.getByTestId("edit-state-actions");
      const content = history.getByTestId("state-field-content");
      await content.fill(LONG_VALUE);
      await content.focus();
      await page.waitForTimeout(300);
      const open = await measure(content, bar);
      expect.soft(open.focused, "the field has the focus").toBe(true);
      expect.soft(open.sideways, "the long value wraps in its field (no sideways scroll)").toBeLessThanOrEqual(1);
      expect.soft(open.hidden, "the field grows to show the whole value").toBeLessThanOrEqual(1);
      expect.soft(open, `the field in focus sits above the Fork bar at ${VIEWPORT.join("x")}`).toSatisfy((at: typeof open) => at.bottom <= at.barTop + 0.5);

      // The on-screen keyboard: the page keeps the lower half for it.
      await page.setViewportSize({ width: VIEWPORT[0], height: KEYBOARD_UP });
      await page.waitForTimeout(500);
      const typing = await measure(content, bar);
      expect.soft(typing.focused, "the field keeps the focus").toBe(true);
      expect.soft(typing, `with the keyboard up (${VIEWPORT[0]}x${KEYBOARD_UP}) the field in focus sits above the Fork bar and on screen`)
        .toSatisfy((at: typeof typing) => at.bottom <= at.barTop + 0.5 && at.bottom <= at.viewBottom + 0.5 && at.top >= 0);

      // Edit as JSON wraps the long string.
      await history.getByTestId("edit-state-as-json").click();
      await history.locator('[data-testid="fork-editor"][data-state="ready"]').waitFor();
      await page.waitForTimeout(500);
      const scroller = history.locator(".cm-scroller");
      expect.soft(await scroller.evaluate((element) => element.scrollWidth - element.clientWidth), "Edit as JSON wraps the long string (no sideways scroll)").toBeLessThanOrEqual(1);
      // Tap the long line to edit it with the keyboard up: the line with the cursor, as the browser draws it, is above the bar.
      await page.setViewportSize({ width: VIEWPORT[0], height: VIEWPORT[1] });
      const longLine = history.locator(".cm-line", { hasText: "dock 14" }).first();
      if (VIEWPORT[0] < 600) await longLine.tap(); else await longLine.click();
      await page.setViewportSize({ width: VIEWPORT[0], height: KEYBOARD_UP });
      await page.waitForTimeout(500);
      const json = await history.locator(".cm-content").evaluate((content, barElement) => {
        const focus = document.getSelection()?.focusNode ?? null;
        const node = focus === null ? null : focus instanceof Element ? focus : focus.parentElement;
        const line = node?.closest(".cm-line") ?? null;
        // The caret itself (a long line wraps over many rows, and the editor scrolls inside itself).
        const selection = document.getSelection();
        const caret = selection === null || selection.rangeCount === 0 ? undefined : [...selection.getRangeAt(0).getClientRects()].at(-1);
        const box = caret ?? (line ?? content).getBoundingClientRect(), barBox = (barElement as HTMLElement).getBoundingClientRect();
        const view = window.visualViewport;
        return { focused: content.contains(document.activeElement), line: line !== null, caret: caret !== undefined, bottom: Math.round(box.bottom), top: Math.round(box.top), barTop: Math.round(barBox.top),
          viewBottom: Math.round(view === null ? window.innerHeight : view.offsetTop + view.height) };
      }, await bar.elementHandle());
      expect.soft(json, "with the keyboard up, the JSON line being edited sits above the Fork bar and on screen")
        .toSatisfy((at: typeof json) => at.focused && at.line && at.caret && at.bottom <= at.barTop + 0.5 && at.bottom <= at.viewBottom + 0.5 && at.top >= 0);
      clean(watched);
    } finally {
      await watched.context.close();
    }
  }, 240_000);
});
