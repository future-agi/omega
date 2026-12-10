// The owner's screenshot checkpoint: the router entry idle, running and finished, in the light and dark
// themes, from the built omega dev in Chromium (router uses a function model (deterministic)), each taken only
// once the page shows that state, then laid out on one contact sheet. Files go to STUDIO_E2E_ARTIFACTS.

import { existsSync, readFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { artifactsDir, e2eEngines, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const STATES = ["idle", "running", "finished"] as const;
const THEMES = ["light", "dark"] as const;

describe.skipIf(!e2eEngines().includes("chromium"))("owner screenshot checkpoint (Chromium, built omega dev, function model (deterministic))", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace("contact-sheet");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    dev?.child.kill("SIGKILL"); // before awaiting the browser close, which can time out under load
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function themed(page: Page, theme: (typeof THEMES)[number]): Promise<void> {
    for (let attempt = 0; attempt < 3 && await page.evaluate(() => document.documentElement.dataset.theme) !== theme; attempt += 1) {
      await page.locator(S.themeToggle).click();
    }
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
  }

  it("shoots idle, running and finished in both themes and lays them out on one sheet", async () => {
    const out = artifactsDir();
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, reducedMotion: "reduce" });
    const shots: Array<{ readonly label: string; readonly file: string }> = [];
    for (const theme of THEMES) {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "router");
      await themed(page, theme);
      const shoot = async (state: (typeof STATES)[number]) => {
        expect(await calmViolations(page)).toEqual([]);
        const file = path.join(out, `${state}-${theme}.png`);
        await page.screenshot({ path: file });
        shots.push({ label: `${state} · ${theme}`, file });
      };
      await shoot("idle");
      await startRun(page, { question: "Which lane?" });
      await page.waitForSelector('[data-node-id="route"][data-status="running"]');
      // Under prefers-reduced-motion the running node is a static state, not a pulse.
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-node-id="route"]')!).animationName)).toBe("none");
      await shoot("running");
      await waitForRunStatus(page, "succeeded");
      await shoot("finished");
    }
    expect(watched.elsewhere).toEqual([]);
    expect(watched.violations).toEqual([]);
    await watched.context.close();

    const sheet = await (await browser.newContext({ viewport: { width: 1320, height: 900 }, deviceScaleFactor: 1 })).newPage();
    const cells = shots.map(({ label, file }) => `<figure><img alt="${label}" src="data:image/png;base64,${readFileSync(file).toString("base64")}">` +
      `<figcaption>${label}</figcaption></figure>`).join("");
    await sheet.setContent(`<!doctype html><html><body style="margin:0;padding:16px;background:#ddd;font:14px system-ui">
      <h1 style="font-size:16px;margin:0 0 12px">Omega Studio · W3a · router entry (function model, deterministic)</h1>
      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px">${cells}</div>
      <style>figure{margin:0}img{width:100%;border:1px solid #999}figcaption{padding:4px 0}</style></body></html>`);
    const contact = path.join(out, "contact-sheet.png");
    await sheet.screenshot({ path: contact, fullPage: true });
    for (const file of [...shots.map((shot) => shot.file), contact]) expect(existsSync(file) && statSync(file).size > 10_000, file).toBe(true);
  }, 120_000);
});
