// A message that cannot go, end to end against the BUILT `omega dev`: one that is too long is told while it stands in the
// box, before anything is made for it; and what the server refuses can still be read a while later.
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

describe.each(e2eEngines())("a message that cannot go in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`refused-message-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });
  const chats = async () =>
    (await dev.api<{ total: number }>("/studio/v1/threads?entry=support&limit=1")).total;

  it("is told before it is sent, and why, and the words stay", async () => {
    const { context } = await watchedContext(browser, { viewport: { width: 390, height: 844 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.locator(S.entryRow("support")).click();
      const box = page.locator('[data-testid="chat-input"]'),
        send = page.locator('[data-testid="chat-send"]'),
        note = page.locator('[data-testid="chat-blocked"]');
      const before = await chats();
      await box.fill("a".repeat(33_000));
      expect(await note.textContent()).toBe(
        "33,000 of 32,000 characters: shorten the message to send it.",
      );
      expect(await send.isDisabled()).toBe(true);
      await box.press("Enter");
      await page.waitForTimeout(500);
      expect(await chats()).toBe(before);
      await box.fill("Where is my order 1042?");
      expect(await note.count()).toBe(0);
      await box.press("Enter");
      await page.waitForSelector(
        '[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]',
        { timeout: 30_000 },
      );
      expect(await chats()).toBe(before + 1);

      await page.route("**/chat/messages*", (route) =>
        route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "invalid_request", message: "this message is refused" },
          }),
        }),
      );
      await box.fill("And order 7?");
      await box.press("Enter");
      await expect
        .poll(() => page.locator('[data-testid="chat-note"]').textContent())
        .toBe("this message is refused");
      await page.waitForTimeout(1_500);
      expect(await page.locator('[data-testid="chat-note"]').textContent()).toBe(
        "this message is refused",
      );
      expect(await box.inputValue()).toBe("And order 7?");
    } finally {
      await context.close();
    }
  }, 90_000);

  it("says that omega dev isn't answering, keeps the text, and takes the words away when it is back", async () => {
    const { context } = await watchedContext(browser, { viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.locator(S.entryRow("support")).click();
      const box = page.locator('[data-testid="chat-input"]'),
        note = page.locator('[data-testid="chat-note"]');
      const answers = page.locator(
        '[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]',
      );
      await box.fill("Where is my order 1042?");
      await box.press("Enter");
      await answers.first().waitFor({ timeout: 30_000 });
      const { port } = dev;
      dev.child.kill("SIGKILL");
      await dev.exited;
      await box.fill("And order 7?");
      await box.press("Enter");
      await expect
        .poll(() => note.textContent())
        .toBe("omega dev isn't answering. Your text is kept: send it again when it is back.");
      await page.waitForTimeout(1_500);
      expect(await note.textContent()).toContain("omega dev isn't answering.");
      dev = await startDev(ws.project, ws.env, port);
      await expect.poll(() => note.textContent(), { timeout: 15_000 }).toBe("");
      expect(await box.inputValue()).toBe("And order 7?");
      await box.press("Enter");
      await expect.poll(() => answers.count(), { timeout: 30_000 }).toBe(2);
    } finally {
      await context.close();
    }
  }, 90_000);
});
