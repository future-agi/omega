// The assistant picker on a phone-width window (390x844), in Chromium against the BUILT `omega dev` on a copy of the Studio
// fixture project: the page does not scroll sideways, the closed conversations strip takes no width, the agent's name and the
// Run settings summary row are whole; the row opens the Run settings sheet, where the assistant select is whole (no select cuts its text)
// beside Assistants; and in the Assistants sheet the chosen assistant's actions (Make default) are visible before any scrolling and sit
// above the search form.
//   pnpm --filter @omega/studio-ui exec vitest run --dir e2e e2e/assistant-phone.spec.ts

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, showRunSettings, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

describe("assistant picker at 390 px", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;

  beforeAll(async () => {
    ws = await workspace("assistant-phone");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width: 390, height: 844 } });
    page = await watched.context.newPage();
  }, 120_000);
  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const box = async (selector: string) => (await page.locator(selector).first().boundingBox())!;
  const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

  const summary = '[data-testid="run-settings-summary"]';
  // The Run settings summary row opens the sheet with the assistant select, the model and the project (each control hidden until then).
  const openSettings = async () => {
    if (await page.locator(summary).getAttribute("aria-expanded") !== "true") await page.locator(summary).click();
    await page.waitForSelector('[data-testid="preset-picker"]');
  };

  it("keeps the bar on the screen, the title with one Run settings row, and the strip closed", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector(summary);
    expect(await sideways()).toBeLessThanOrEqual(0);
    // The agent's name is whole, and the one Run settings row is a 44 px target inside the window naming the assistant in words that
    // are not cut; the chip, the select and the Assistants link are not drawn until the row is opened.
    const row = await box(summary);
    expect(await page.locator(".chat-bar .run-title").evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(row.x).toBeGreaterThanOrEqual(0);
    expect(row.x + row.width).toBeLessThanOrEqual(390);
    expect(row.height).toBeGreaterThanOrEqual(44);
    expect((await page.locator(summary).textContent() ?? "").includes("Support's own agent"), "run-settings-summary: the entry's display name").toBe(true);
    expect(await page.locator(summary).evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.locator('[data-testid="preset-chip"]').isVisible()).toBe(false);
    expect(await page.locator('[data-testid="preset-picker"]').isVisible()).toBe(false);
    expect(await page.locator('[data-testid="presets-open"]').isVisible()).toBe(false);
    // Opened, the select is drawn on a row of its own: a 44 px target inside the window, named by its label; Assistants is beside it.
    await showRunSettings(page);
    await openSettings();
    const select = await box('[data-testid="preset-picker"]');
    expect(await page.locator('[data-testid="preset-picker"]').isVisible()).toBe(true);
    expect(select.height).toBeGreaterThanOrEqual(44);
    expect(select.x).toBeGreaterThanOrEqual(0);
    expect(select.x + select.width).toBeLessThanOrEqual(390);
    expect(await page.locator('[data-testid="preset-picker"]').evaluate((node) => (node as HTMLSelectElement).labels?.[0]?.textContent) === "Agent", "preset-picker label").toBe(true);
    expect(await page.locator('[data-testid="preset-chip"]').isVisible()).toBe(false);
    const open = await box('[data-testid="presets-open"]');
    expect(open.height).toBeGreaterThanOrEqual(44);
    expect(open.x + open.width).toBeLessThanOrEqual(390);
    expect(await sideways()).toBeLessThanOrEqual(0);
    await page.locator('[data-testid="run-settings-close"]').click();
    expect(await page.locator('[data-testid="preset-picker"]').isVisible()).toBe(false);
    // The closed conversations rail is not a 48 px column beside the chat.
    const rail = await page.locator(".chat-workspace > .rail").first().boundingBox();
    expect(rail === null || rail.width < 24).toBe(true);
    const main = await box(".chat-main");
    expect(main.x).toBeLessThan(8);
    // The chat bar keeps the Chat | Graph toggle whole.
    for (const segment of await page.locator(".chat-bar .mode-segment").all()) {
      expect(await segment.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
  }, 60_000);

  it("picking an assistant in the Run settings select changes the summary row and the New runs note", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await openSettings();
    const options = await page.locator('[data-testid="preset-picker"] option:not([disabled])').evaluateAll((nodes) => nodes.map((node) => (node as HTMLOptionElement).value));
    if (options.length < 2) return;
    await page.locator('[data-testid="preset-picker"]').selectOption(options[1]!);
    const name = await page.locator('[data-testid="preset-chip"] .preset-chip-name').textContent();
    expect(name).not.toContain("own agent");
    expect((await page.locator('[data-testid="preset-new-runs"]').textContent() ?? "").startsWith(`New runs use ${name}`), "preset-new-runs: the chip's assistant").toBe(true);
    expect((await page.locator(summary).textContent() ?? "").includes(name!), "run-settings-summary: the chosen assistant").toBe(true);
    const make = page.locator('[data-testid="preset-make-default"]');
    if (await make.count() > 0) expect((await make.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await sideways()).toBeLessThanOrEqual(0);
    await page.locator('[data-testid="preset-picker"]').selectOption("");
  }, 60_000);

  it("shows Make default in the sheet before any scrolling, above the search form", async () => {
    await openSettings();
    await page.locator('[data-testid="presets-open"]').click();
    await page.waitForSelector('[data-testid="preset-sheet"]');
    await page.locator('[data-testid="preset-new"]').click();
    await page.locator('[data-testid="preset-name"]').fill("Ada");
    await page.locator('[data-testid="preset-instructions"]').fill("Persona: Ada. Answer briefly.");
    await page.locator('[data-testid="preset-save"]').click();
    await page.waitForSelector('[data-testid="preset-detail"]');
    const make = await box('[data-testid="preset-default"]');
    const sheet = await box('[data-testid="preset-sheet"]');
    expect(make.y).toBeGreaterThanOrEqual(sheet.y);
    expect(make.y + make.height).toBeLessThanOrEqual(Math.min(sheet.y + sheet.height, 844));
    // The sheet's actions are at least 44 px tall, each label on one line, and inside the sheet.
    const actions = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="preset-detail"] .sheet-actions > *')].map((item) => {
      const box = item.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(item);
      const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
      return { label: item.getAttribute("data-testid") ?? item.tagName.toLowerCase(), height: box.height, lines, right: box.right };
    }));
    expect(actions.length).toBeGreaterThan(2);
    expect(actions.filter((item) => item.height < 44 || item.lines > 1 || item.right > 390)).toEqual([]);
    const search = await box('[data-testid="preset-search"]');
    expect(make.y).toBeLessThan(search.y);
    expect(await sideways()).toBeLessThanOrEqual(0);
    expect(watched.errors).toEqual([]);
  }, 60_000);
});
