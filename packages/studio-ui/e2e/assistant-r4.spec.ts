// The assistant picker in Chromium against the BUILT `omega dev` with the page's real Content-Security-Policy (form-action 'none'):
// Save assistant goes through the app's handler and never through a native form submit, from the Graph view's composer as well as
// from the chat bar. Then the run line's words and the phone layout (390 px): the composer's controls are at least 44 px tall, the
// header names the agent, and the line that follows Make default takes two lines at most. Clicks and typing only.
//   pnpm --filter @omega/studio-ui exec vitest run --dir e2e e2e/assistant-r4.spec.ts

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, showRunSettings, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const NAME = "Careful router v1";
const LONG = "Careful refund and billing escalation router assistant v1";

describe.each([["1440 px", { width: 1440, height: 900 }], ["390 px", { width: 390, height: 844 }]] as const)("assistant picker, %s", (_label, viewport) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = viewport.width < 600;

  beforeAll(async () => {
    ws = await workspace(`assistant-r4-${viewport.width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport });
    page = await watched.context.newPage();
  }, 120_000);
  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const open = async (entry: string) => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow(entry)).click();
    await showRunSettings(page);
    // An entry with a chat bar shows the assistant choice at once (on a phone, the Run settings summary row that holds it); a
    // Graph-only entry shows its Assistants… action.
    await page.locator('[data-testid="preset-picker"], [data-testid="preset-chip"], [data-testid="story-action-settings"], [data-testid="run-settings-summary"]')
      .filter({ visible: true }).first().waitFor();
  };
  // On a phone the chat bar's Run settings are one summary row that opens a sheet with the picker and "Assistants".
  const openRunSettings = async () => {
    const summary = page.locator('[data-testid="run-settings-summary"]');
    if (await summary.isVisible() && await summary.getAttribute("aria-expanded") !== "true") await summary.click();
  };
  const openSheet = async () => {
    await openRunSettings();
    const opener = page.locator('[data-testid="presets-open"], [data-testid="preset-chip"], [data-testid="story-action-settings"]').filter({ visible: true }).first();
    await opener.click();
    await page.waitForSelector('[data-testid="preset-sheet"]');
  };
  const pickAssistant = async (name: string) => {
    const picker = page.locator('[data-testid="preset-picker"]');
    if (await picker.isVisible()) { await picker.selectOption({ index: 1 }); return; }
    await openSheet();
    await page.locator(`[data-testid="preset-row"]:has(.preset-row-name:text-is("${name}"))`).click();
    // A row only shows the assistant; Use for next run picks it.
    const use = page.locator('[data-testid="preset-use"]');
    if (await use.count() > 0) await use.click();
    await page.locator('[data-testid="preset-sheet-close"]').click();
  };
  const nestedForms = () => page.evaluate(() => document.querySelectorAll("form form").length);

  it("Graph view: the Assistants sheet is no form inside the composer's form, and Save assistant lists the new assistant", async () => {
    await open("router");
    await openSheet();
    expect(await nestedForms(), "no form sits inside another form").toBe(0);
    await page.locator('[data-testid="preset-new"]').click();
    await page.locator('[data-testid="preset-name"]').fill(NAME);
    await page.locator('[data-testid="preset-instructions"]').fill("Answer with exactly {\"route\":\"fast\"}.");
    expect(await nestedForms()).toBe(0);
    await page.locator('[data-testid="preset-save"]').click();
    await page.waitForSelector(`[data-testid="preset-row"]:has(.preset-row-name:text-is("${NAME}"))`, { timeout: 10_000 });
    expect(watched.violations, "no native form submit reached the Content-Security-Policy").toEqual([]);
    await page.locator('[data-testid="preset-sheet-close"]').click();
  }, 60_000);

  it("Graph view: a run with the assistant says 'Ran with <assistant> (v<n>)' in the run line", async () => {
    await open("router");
    await pickAssistant(NAME);
    expect(await page.locator('[data-testid="run-note"]').textContent(), "the composer says what the next run uses").toContain(`Next run uses ${NAME} (v1)`);
    await page.locator("textarea.composer-message").fill("hello");
    await page.locator("textarea.composer-message").press("Enter");
    await page.waitForSelector('[data-testid="run-preset"]', { timeout: 30_000 });
    expect((await page.locator('[data-testid="run-preset"]').first().textContent())?.trim()).toBe(`Ran with ${NAME} (v1)`);
  }, 60_000);

  it("chat bar: Save assistant works and Make default says what it did in at most two lines", async () => {
    await open("support");
    await openSheet();
    expect(await nestedForms()).toBe(0);
    await page.locator('[data-testid="preset-new"]').click();
    await page.locator('[data-testid="preset-name"]').fill(LONG);
    await page.locator('[data-testid="preset-instructions"]').fill("Persona: Careful. Answer briefly.");
    await page.locator('[data-testid="preset-save"]').click();
    await page.waitForSelector(`[data-testid="preset-row"]:has(.preset-row-name:text-is("${LONG}"))`, { timeout: 10_000 });
    const bar = page.locator('[data-testid="preset-make-default"]');
    if (await bar.isVisible()) { await page.locator('[data-testid="preset-sheet-close"]').click(); await bar.click(); }
    else await page.locator('[data-testid="preset-default"]').click();
    const done = page.locator('[data-testid="preset-default-done"]');
    await done.waitFor();
    const lines = await done.evaluate((node) => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)));
    expect(lines, `"${await done.textContent()}" takes ${lines} lines`).toBeLessThanOrEqual(2);
    expect(watched.violations).toEqual([]);
  }, 60_000);

  it("no entry's page nests a form inside a form, with the Assistants sheet or Run settings open", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    const entries = await page.locator('[data-testid="entry-row"]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-entry-id") ?? ""));
    expect(entries.length).toBeGreaterThan(5);
    const nested: string[] = [];
    for (const entry of entries) {
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.locator(S.entryRow(entry)).click();
      await showRunSettings(page);
      await page.waitForTimeout(400);
      if (await nestedForms() > 0) nested.push(`${entry}: page`);
      for (const opener of ['[data-testid="presets-open"]', '[data-testid="preset-chip"]', 'button.text-button:text-is("Run settings")']) {
        const button = page.locator(opener).first();
        if (await button.count() === 0 || !(await button.isVisible())) continue;
        await button.click();
        await page.waitForTimeout(250);
        if (await nestedForms() > 0) nested.push(`${entry}: ${opener}`);
        await page.keyboard.press("Escape");
      }
    }
    expect(nested).toEqual([]);
  }, 180_000);

  if (phone) {
    it("phone: the composer's and the picker's controls are at least 44 px tall", async () => {
      const smallControls = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".composer-foot button, .composer-foot select, .preset-picker button, .preset-picker select, .chat-bar button, .chat-bar select")]
        .filter((node) => { const box = node.getBoundingClientRect(); return box.width > 0 && box.height > 0; })
        .map((node) => ({ name: `${node.tagName.toLowerCase()}:${(node.textContent ?? "").trim().slice(0, 16) || node.className}`, height: Math.round(node.getBoundingClientRect().height) }))
        .filter((item) => item.height < 44));
      for (const entry of ["router", "support"]) {
        await open(entry);
        expect(await smallControls(), `${entry}: controls under 44 px`).toEqual([]);
        // The chat bar's picker lives in the Run settings sheet on a phone: its controls are measured with the sheet open.
        if (await page.locator('[data-testid="run-settings-summary"]').isVisible()) {
          await openRunSettings();
          await page.locator('[data-testid="preset-picker"]').waitFor();
          expect(await smallControls(), `${entry}: Run settings controls under 44 px`).toEqual([]);
          await page.locator('[data-testid="run-settings-close"]').click();
        }
      }
    }, 60_000);

    it("phone: the header names the agent in whole", async () => {
      await open("router");
      const crumb = page.locator(".crumbs .crumb-entry");
      expect(await crumb.textContent()).toBe("Router");
      expect(await crumb.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    }, 60_000);
  }
});
