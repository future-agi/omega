// Run several inputs, end to end against the BUILT `omega dev`: a line that lacks what Checkout declares is named with its
// field and nothing starts; the ordinary box says the same of it; a right line runs.
import { rm } from "node:fs/promises";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const GOOD = '{"customer":{"name":"Nora"},"items":[{"sku":"cup","qty":1}],"priority":"normal"}';

describe.each(e2eEngines())("Run several holds each line to the agent's fields in %s", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`several-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });
  const runs = async () => ((await dev.api("/studio/v1/runs")) as { runs: unknown[] }).runs.length;

  it("names the line and the field, starts nothing, and runs a right line", async () => {
    const { context } = await watchedContext(browser, { viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.goto(`${dev.link.split("#")[0]!}#/e/checkout`);
      await page.locator('[data-testid="run-many-open"]').click();
      const box = page.locator('[data-testid="run-many-inputs"]');
      expect(await page.locator('[data-testid="run-many-takes"]').textContent()).toContain(
        "takes an object with customer, items, priority",
      );
      for (const [lines, words] of [
        ["[1,2]", "Line 1: The input must be an object."],
        [`${GOOD}\n{"customer":"Nora"}`, "Line 2: /customer must be an object."],
        ["{}", "Line 1: The input needs customer."],
      ] as const) {
        await box.fill(lines);
        expect(await page.locator('[data-testid="run-many-problem"]').textContent()).toContain(
          words,
        );
        expect(await page.locator('[data-testid="run-many-start"]').count()).toBe(0);
      }
      expect(await runs()).toBe(0);
      await box.fill(GOOD);
      await page.locator('[data-testid="run-many-start"]').click();
      await expect
        .poll(() => page.locator('[data-testid="run-many-notice"]').textContent())
        .toContain("Started 1 run.");
      expect(await runs()).toBe(1);
    } finally {
      await context.close();
    }
  }, 90_000);
});
