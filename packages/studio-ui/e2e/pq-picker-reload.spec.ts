// The composer's project and assistant choices in Chromium against the BUILT `omega dev`: both are chosen beside Run, survive a reload in
// the same browser context, and are shown there again; the select beside Run lists assistants (models are chosen in Run settings);
// Make default is drawn disabled on the default assistant; and at 390 px Run settings does not scroll sideways and its selects stay inside
// the dialog. Clicks and typing only.
//   STUDIO_E2E_ENGINES=chromium pnpm --filter @omega/studio-ui exec vitest run --dir e2e e2e/pq-picker-reload.spec.ts

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const ASSISTANT = "Night shift router";
const PROJECT = "Support triage";

describe("project and assistant beside Run", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;

  beforeAll(async () => {
    ws = await workspace("pq-picker-reload");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await watched?.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const foot = () => page.locator(".composer").first();
  const assistantSelect = () => foot().locator(`select:has(option:text-is("${ASSISTANT} · v1")), select:has(option:text("own agent"))`).first();
  const projectSelect = () => foot().locator('select:has(option:text-is("No project"))').first();
  const optionTexts = (select: ReturnType<typeof projectSelect>) => select.locator("option").allTextContents();
  const openRouter = async () => {
    await page.evaluate(() => { location.hash = "#/e/router"; });
    await page.waitForSelector('[data-testid="composer-message"]');
  };

  it("creates a project and a new assistant", async () => {
    await page.locator('[data-testid="projects-link"]').click();
    await page.waitForSelector('[data-testid="projects-page"]');
    await page.locator('[data-testid="project-new"]').click();
    await page.locator('[data-testid="project-name"]').fill(PROJECT);
    await page.locator('[data-testid="project-save"]').click();
    await page.waitForSelector('[data-testid="project-row"]');
    await openRouter();
    await page.locator('[data-testid="story-action-settings"], [data-testid="presets-open"], [data-testid="preset-chip"]').filter({ visible: true }).first().click();
    await page.waitForSelector('[data-testid="preset-sheet"]');
    await page.locator('[data-testid="preset-new"]').click();
    await page.locator('[data-testid="preset-name"]').fill(ASSISTANT);
    await page.locator('[data-testid="preset-instructions"]').fill("Answer with exactly {\"route\":\"fast\"}.");
    await page.locator('[data-testid="preset-save"]').click();
    await page.waitForSelector(`[data-testid="preset-row"]:has(.preset-row-name:text-is("${ASSISTANT}"))`, { timeout: 10_000 });
    await page.locator('[data-testid="preset-sheet-close"]').click();
  }, 60_000);

  it("the select beside Run lists assistants, not models, and the project select lists the project", async () => {
    await openRouter();
    await assistantSelect().waitFor({ timeout: 10_000 });
    const assistants = (await optionTexts(assistantSelect())).join("|");
    expect(assistants).toContain("own agent");
    expect(assistants).toContain(ASSISTANT);
    const modelLike = await foot().locator("select").evaluateAll((nodes) => nodes.flatMap((node) => [...(node as HTMLSelectElement).options].map((option) => option.text)).filter((text) => /^Default \(|gpt|claude|mock/i.test(text)));
    expect(modelLike, "no model is listed beside Run").toEqual([]);
    expect(await optionTexts(projectSelect())).toEqual(["No project", PROJECT]);
  }, 60_000);

  it("choosing a project does not open Run settings", async () => {
    await openRouter();
    await projectSelect().selectOption({ label: PROJECT });
    expect(await page.locator('[data-testid="run-options-sheet"]').count()).toBe(0);
  }, 60_000);

  it("the chosen assistant and project are still chosen, and shown beside Run, after a reload in the same context", async () => {
    await openRouter();
    await assistantSelect().selectOption({ label: `${ASSISTANT} · v1` });
    await projectSelect().selectOption({ label: PROJECT });
    await page.reload();
    await page.waitForSelector('[data-testid="composer-message"]');
    await assistantSelect().waitFor({ timeout: 10_000 });
    expect(await assistantSelect().evaluate((node) => (node as HTMLSelectElement).selectedOptions[0]?.text), "assistant after reload").toContain(ASSISTANT);
    expect(await projectSelect().evaluate((node) => (node as HTMLSelectElement).selectedOptions[0]?.text), "project after reload").toBe(PROJECT);
    const projectControls = await page.locator("select").evaluateAll((nodes) => nodes.filter((node) => [...(node as HTMLSelectElement).options].some((option) => option.text === "No project")).length);
    expect(projectControls, "project-choice count").toBe(1);
    expect(await page.locator('.composer-foot [data-testid="project-choice"]').count(), "project-choice inside composer-foot").toBe(1);
    expect(await page.locator('[data-testid="run-options-sheet"] select').evaluateAll((nodes) => nodes.filter((node) => [...(node as HTMLSelectElement).options].some((option) => option.text === "No project")).length), "project-choice inside run-options-sheet").toBe(0);
  }, 60_000);

  it("Make default is disabled, with a reason, on the assistant that is already the default", async () => {
    await openRouter();
    await assistantSelect().selectOption({ label: `${ASSISTANT} · v1` });
    await foot().getByRole("button", { name: "Make default" }).click();
    await page.waitForSelector('[data-testid="preset-default-done"]');
    const button = foot().getByRole("button", { name: "Make default" });
    expect(await button.count(), "Make default stays drawn on the default").toBe(1);
    expect(await button.isDisabled()).toBe(true);
    expect(((await button.getAttribute("title")) ?? (await foot().innerText())).length).toBeGreaterThan(3);
  }, 60_000);

  it("at 390 px Run settings does not scroll sideways and its selects stay inside the dialog, 44 px high; it carries the model choice", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openRouter();
    await page.locator('[data-testid="run-settings-open"], button.text-button:text-is("Run settings")').filter({ visible: true }).first().click();
    await page.waitForSelector('[data-testid="run-options-sheet"]');
    // The model choice is drawn once the page has read the models, which can be after the sheet opens.
    await page.waitForSelector('[data-testid="run-options-sheet"] [data-testid="model-picker"]');
    const measured = await page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="run-options-sheet"]')!.getBoundingClientRect();
      const selects = [...document.querySelectorAll('[data-testid="run-options-sheet"] select')].map((node) => {
        const box = node.getBoundingClientRect();
        return { id: node.getAttribute("data-testid") ?? "", left: box.left - dialog.left, right: dialog.right - box.right, height: box.height };
      });
      return { sideways: document.documentElement.scrollWidth - window.innerWidth, dialogScroll: (document.querySelector('[data-testid="run-options-sheet"]') as HTMLElement).scrollWidth - dialog.width, selects };
    });
    expect(measured.sideways, "the page does not scroll sideways").toBeLessThanOrEqual(0);
    expect(measured.dialogScroll, "the dialog does not scroll sideways").toBeLessThanOrEqual(1);
    const busy = measured.selects.find((item) => item.id === "option-multitask")!;
    expect(busy.left, "busy select starts inside the dialog").toBeGreaterThanOrEqual(-0.5);
    expect(busy.right, "busy select ends inside the dialog").toBeGreaterThanOrEqual(-0.5);
    for (const item of measured.selects) expect(item.height, `${item.id} is at least 44 px high`).toBeGreaterThanOrEqual(43.5);
    const sheetOptions = await page.locator('[data-testid="run-options-sheet"] select option').allTextContents();
    expect(sheetOptions.some((text) => /^Default \(/.test(text)), "the model choice is in Run settings").toBe(true);
    await page.locator('[data-testid="run-options-done"]').click();
  }, 60_000);
});
