// Why the project did not load, on the page itself, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run)
// against the BUILT `omega dev` with a temp HOME/XDG (harness.ts). No model is called.
//
//   a broken omega.studio.json: the header's line opens the file, the line and the column by a click and by the keyboard, at
//   1280 and 390 px, and keeps them open over the next save; Esc closes them, and the next good save takes the line away

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

describe.each(e2eEngines())("why Studio does not load, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`dev-problem-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it.each([1280, 390])(
    "a manifest with a mistake: the header's line opens the reason (%i px)",
    async (width) => {
      const watched = await watchedContext(browser, {
        viewport: { width, height: width < 600 ? 844 : 800 },
      });
      const page = await watched.context.newPage();
      page.setDefaultTimeout(20_000);
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
      const manifest = path.join(ws.project, "omega.studio.json");
      const good = readFileSync(manifest, "utf8");
      const line = page.getByTestId("dev-problem");
      const reason = page.getByTestId("dev-problem-reason");
      try {
        writeFileSync(manifest, good.replace(",", ""));
        await line.waitFor();
        expect(await line.getAttribute("aria-label")).toContain("The project didn't load.");
        expect(await reason.count()).toBe(0);
        await line.click();
        await expect
          .poll(() => reason.innerText(), { timeout: 10_000 })
          .toMatch(/omega\.studio\.json[\s\S]*line \d+ column \d+/);
        const first = await reason.innerText();
        expect(first).toContain("shows the project as it last loaded");
        // Saved again with another mistake: the new reason is there without another click.
        writeFileSync(manifest, `${good.trimEnd()} x\n`);
        await expect
          .poll(async () => (await reason.isVisible()) && (await reason.innerText()) !== first, {
            timeout: 20_000,
          })
          .toBe(true);
        const box = await reason.boundingBox();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        if (engine !== "webkit")
          await page.screenshot({
            path: path.join(artifactsDir(), `dev-problem-${width}-${engine}.png`),
          });
        await page.keyboard.press("Escape");
        await reason.waitFor({ state: "detached" });
        expect(await line.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.keyboard.press("Enter");
        await reason.waitFor();
      } finally {
        writeFileSync(manifest, good);
      }
      await line.waitFor({ state: "detached", timeout: 30_000 });
      expect(await reason.count()).toBe(0);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    120_000,
  );
});
