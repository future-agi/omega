// "?" on a start page just opened, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the
// built `omega dev`: Home puts the focus in the first agent's box by itself, and "?" opens Help from there while the box
// is empty. Once the box holds something, "?" is typed. No model is called.

import { rm } from "node:fs/promises";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

describe.each(e2eEngines())("the question mark on Home, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`help-key-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("opens Help from the empty box that has the focus, and is typed into one that holds something", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 800 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(dev.link);
    const box = page.getByTestId("ask-box").first();
    const hasFocus = () => box.evaluate((field) => field === document.activeElement);
    await expect.poll(hasFocus).toBe(true);
    await page.keyboard.press("?");
    await page.getByTestId("help-sheet").waitFor();
    expect(await box.inputValue()).toBe("");
    await page.keyboard.press("Escape");
    await page.getByTestId("help-sheet").waitFor({ state: "detached" });
    await expect.poll(hasFocus).toBe(true);
    await page.keyboard.type("Where is it?");
    expect(await box.inputValue()).toBe("Where is it?");
    expect(await page.getByTestId("help-sheet").count()).toBe(0);
    await watched.context.close();
  }, 60_000);
});
