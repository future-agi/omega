// An answer that a person stops while it is written, end to end against the BUILT `omega dev`: the text stays, and the page
// says that the agent does not get it with the next message, also after a reload; and it does not say that no model was called.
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

describe.each(e2eEngines())("a stopped answer in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`stopped-answer-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("says that the agent does not get its text", async () => {
    const { context } = await watchedContext(browser, { viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.locator(S.entryRow("support")).click();
      const box = page.locator('[data-testid="chat-input"]'),
        reply = page.locator('[data-testid="chat-message"][data-role="agent"]').last();
      await box.fill(
        "write a list of forty labels, one on each line, and then the same list again",
      );
      await box.press("Enter");
      await expect
        .poll(
          () =>
            reply
              .locator('[data-testid="chat-text"]')
              .textContent()
              .catch(() => ""),
          { timeout: 20_000 },
        )
        .toContain("Reply");
      await page.locator('[data-testid="chat-stop"]').click();
      const said = async () => {
        await page.waitForSelector(
          '[data-testid="chat-message"][data-role="agent"][data-status="cancelled"]',
        );
        expect(await reply.locator('[data-testid="chat-left-out"]').textContent()).toBe(
          "The agent does not get this text with your next message.",
        );
        await expect.poll(() => reply.textContent()).toContain("no model call had ended");
        expect(await reply.textContent()).not.toContain("did not call a model");
      };
      await said();
      await page.reload();
      await said();
      await box.fill("go on");
      await box.press("Enter");
      await page.waitForSelector(
        '[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]',
        { timeout: 30_000 },
      );
      expect(await page.locator('[data-testid="chat-left-out"]').count()).toBe(1);
    } finally {
      await context.close();
    }
  }, 90_000);
});
