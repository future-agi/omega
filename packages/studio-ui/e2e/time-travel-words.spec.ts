// Time travel in a person's words, through the UI of the BUILT app (scripted State edit entry; keyless; loopback only):
// Compare says what changed per step and key (raw view behind a toggle, no ids); Edit state is a labelled form with
// Continue in view; a continued run is a branch everywhere, its row says where it was edited; History says saved points;
// and on a phone the editor does not clip, nothing scrolls sideways and the targets are 44 px.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
const SIZES = [{ name: "1440", width: 1440, height: 900 }, { name: "390", width: 390, height: 844 }] as const;

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

describe("Time travel reads in words (Chromium, built dev server, real CSP)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("time-travel-words");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const inView = async (page: Page, target: Locator) => {
    const box = await target.boundingBox();
    const view = page.viewportSize()!;
    return box !== null && box.y >= 0 && box.y + box.height <= view.height && box.x >= 0 && box.x + box.width <= view.width;
  };
  const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  const small = (page: Page, target: Locator) => target.evaluateAll((nodes) => nodes.flatMap((node) => {
    const box = (node as HTMLElement).getBoundingClientRect();
    return box.height < 43.5 ? [`${(node as HTMLElement).innerText.trim().slice(0, 30)} ${Math.round(box.height)}px`] : [];
  }));

  for (const size of SIZES) {
    it(`at ${size.name}: edit a step as a form, Continue in view, a branch named once, Compare in words, saved points`, async () => {
      const watched = await watchedContext(browser, { viewport: { width: size.width, height: size.height }, ...(size.width < 600 ? { hasTouch: true, isMobile: true } : {}) });
      try {
        const page = await watched.context.newPage();
        await page.goto(dev.link);
        await page.locator(HOME_READY).waitFor();
        await page.locator('[data-testid="entry-row"][data-entry-id="state-edit"]').click();
        await page.locator('[data-testid="entry-view"][data-entry-id="state-edit"]').waitFor();
        await page.getByTestId("composer-message").fill("Write the notes.");
        await page.keyboard.press("Enter");
        const turn = page.locator('[data-testid="turn"][data-turn="1"][data-status="succeeded"]');
        await turn.waitFor({ timeout: 30_000 });
        const parentId = (await turn.getAttribute("data-run-id"))!;

        // Edit state: a form, not a JSON dump; ids stay out of it; the action bar is in view without scrolling past the fields.
        await turn.getByTestId("turn-menu").click();
        await turn.getByRole("menuitem", { name: "Edit state", exact: true }).click();
        const drawer = page.getByRole("dialog", { name: "Edit state", exact: true });
        await drawer.waitFor();
        await drawer.getByTestId("state-form").waitFor();
        expect(await drawer.getByTestId("fork-editor").count(), "no JSON editor until asked for").toBe(0);
        const formText = await drawer.innerText();
        expect(formText).not.toMatch(/run_[0-9a-f]{6}|trace_[0-9a-f]{6}|thread_[0-9a-f]{6}/);
        const content = drawer.getByTestId("state-field-content");
        await content.waitFor();
        await content.fill("Edited by hand");
        const save = drawer.getByTestId("edit-state-save");
        expect(await inView(page, save), "Fork from here in view").toBe(true);
        expect(await noSideways(page), "no sideways scroll in the editor").toBe(true);
        if (size.width < 600) expect(await small(page, drawer.locator("button, input, select, textarea")), "targets under 44 px").toEqual([]);
        await save.click();
        await drawer.getByTestId("edit-state-result").waitFor();
        const cont = drawer.getByTestId("edit-state-continue");
        expect(await inView(page, cont), "Continue in view after the fork").toBe(true);
        expect(await inView(page, drawer.getByTestId("edit-state-open-run")), "Open run in view").toBe(true);
        expect(await noSideways(page), "no sideways scroll after the fork").toBe(true);
        await cont.click();
        await expect.poll(() => runIdOf(page)).not.toBe(parentId);
        const forkId = runIdOf(page);
        await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
        await drawer.waitFor({ state: "detached" });

        expect(await page.locator('[data-testid="story"]').innerText(), "no stray lineage text").not.toContain("from the branch it came from");
        expect(await noSideways(page), "no sideways scroll in the story").toBe(true);

        // One noun: the switcher says Branch 2 of 2, the list says Turn 1 · Branch 2 and counts "1 turn · 2 branches"; the fork's row says where it was edited.
        expect(await page.locator('[data-testid="turn-versions"]').innerText()).toMatch(/Branch 2 of 2/);
        expect(await page.locator('[data-testid="story"]').innerText()).not.toMatch(/\b2 turns\b/);
        await page.locator('[data-testid="turn"][data-turn="1"]').getByTestId("turn-menu").click();
        await page.getByTestId("turn-action-conversations").click();
        await page.locator('[data-testid="threads-rail"][data-open="true"]').waitFor();
        const row = page.locator('[data-testid="thread-row"][data-current="true"]');
        if ((await row.getByTestId("thread-caret").getAttribute("aria-expanded")) !== "true") await row.getByTestId("thread-caret").click();
        const names = await row.locator('[data-testid="thread-run"] .thread-run-name').allInnerTexts();
        // The open run (the fork) leads with the OpenRunMark shape, then its relation glyph; the other run carries no mark.
        expect(names.map((name) => ({ open: name.startsWith("▸"), label: name.replace(/^▸\s*/, "").replace(/^[↻⑂⧉]\s*/, "").trim() }))).toEqual([
          { open: false, label: "Turn 1 · Branch 1 · Original" },
          { open: true, label: "Turn 1 · Branch 2" },
        ]);
        expect(await row.locator('[data-testid="thread-run"]:has([data-testid="thread-run-open"])').getAttribute("data-run-id"), "the mark is on the open fork").toBe(forkId);
        await expect.poll(async () => (await row.getByTestId("thread-run-edited").allInnerTexts()).join("|")).toMatch(/^Fork: [^|=]+ at Draft$/);
        expect(await row.getByTestId("thread-branches").innerText()).toBe("2 branches");
        expect(await noSideways(page), "no sideways scroll in the list").toBe(true);
        await page.locator('[data-testid="threads-rail"] .rail-hide').click();
        await expect.poll(() => page.locator('[data-testid="threads-rail"][data-open="true"]').count()).toBe(0);

        // History and Compare in words.
        await page.locator('[data-testid="turn"][data-turn="1"]').getByTestId("turn-menu").click();
        await page.getByRole("menuitem", { name: "Thread state history", exact: true }).click();
        const history = page.getByRole("dialog", { name: "Thread state history", exact: true });
        await history.waitFor();
        await expect.poll(() => history.innerText()).toContain("Saved points, newest first");
        const historyText = await history.innerText();
        expect(historyText).not.toMatch(/checkpoint/i);
        expect(historyText).not.toMatch(/Show all of steps Item/);
        expect(await noSideways(page), "no sideways scroll in History").toBe(true);
        await history.getByRole("button", { name: "Close", exact: true }).click();

        await page.locator('[data-testid="turn"][data-turn="1"]').getByTestId("turn-menu").click();
        await page.getByRole("menuitem", { name: "Compare saved points", exact: true }).click();
        const compare = page.getByRole("dialog", { name: "Compare saved points", exact: true });
        await compare.waitFor();
        await compare.getByTestId("checkpoint-compare-words").waitFor();
        const words = await compare.getByTestId("checkpoint-compare-words").innerText();
        expect(words, "one count, the same words as the chat diff").toMatch(/^\d+ fields? changed$/m);
        expect(words).toContain("Step 'Draft'");
        expect(words).not.toMatch(/run_[0-9a-f]{6}|trace_[0-9a-f]{6}|thread_[0-9a-f]{6}|steps\[|nodes\./);
        expect(await compare.getByTestId("checkpoint-compare-row").count(), "the raw diff is closed").toBe(0);
        await compare.getByTestId("checkpoint-compare-raw-toggle").click();
        expect(await compare.getByTestId("checkpoint-compare-row").count(), "the raw diff opens").toBeGreaterThan(0);
        expect(await noSideways(page), "no sideways scroll in Compare").toBe(true);
        clean(watched);
      } finally {
        await watched.context.close();
      }
    }, 180_000);
  }
});
