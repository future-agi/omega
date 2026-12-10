// U2 K5 from the keyboard (STUDIO-10X §6.9 "the card takes focus; Enter primary", §10 K5), end to end in Chromium,
// Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG
// (harness.ts). Scripted: the fixture's keyless function models and tools (deterministic). Every non-loopback request,
// CSP violation and page error fails. It answers finding K5 of the S1 fix verification (verify2, all three engines): a
// message TYPED into the story's composer and sent with Enter whose turn fails left focus in the composer, so Enter sent
// another message instead of doing the failure card's primary. The box a turn was sent from now gives focus to the card
// the turn raises until someone types there again (src/input/send-focus.ts).
//
//   Enter       the router fixture's FAIL_QUESTION typed into the message box and sent with Enter: the failure card's Retry
//               this step takes focus; Enter retries (version 2), and its card takes focus again
//   typing      typed again after the send (the box cleared, then new words): the failure card never takes focus from the
//               box, and the new words stay in it
//   ⌘↵ in JSON  checkout's declined card sent with ⌘↵ from the JSON box: Retry this step takes focus from the box

import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, fillRawInput } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { evidenceDir, filledButtons, shoot } from "./u2-support.js";

// The fixture's words (packages/studio/fixtures/studio-fixture/entries/router.ts and checkout.ts), said here so this
// file loads no project module.
const FAIL_QUESTION = "Fail the route, please.";
const ROUTE_FAILURE = "The route model is down (scripted failure).";
const DECLINED = "Card declined by the fixture bank (declineCard is true).";
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? document.activeElement?.tagName.toLowerCase() ?? null);

describe.each(e2eEngines())("U2 K5 from the keyboard in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const record: Record<string, unknown> = { evidence: "scripted", engine };

  beforeAll(async () => {
    ws = await workspace(`u2-send-focus-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-send-focus-${engine}.json`), `${JSON.stringify(record, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  /** Records every element that takes focus from now on (for the evidence file and failure messages). */
  async function traceFocus(page: Page): Promise<() => Promise<string[]>> {
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __focus: string[] }).__focus = seen;
      document.addEventListener("focusin", (event) => {
        const target = event.target as HTMLElement;
        seen.push(target.getAttribute("data-testid") ?? target.tagName.toLowerCase());
      }, true);
    });
    return () => page.evaluate(() => (window as unknown as { __focus: string[] }).__focus);
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  it("Enter in the message box, the turn fails: Retry this step takes focus; Enter retries and the new card takes it again", async () => {
    const { watched, page } = await openPage("#/e/router");
    await page.waitForSelector('[data-testid="story-empty"]');
    // K1: the box has focus, ready for a message.
    await expect.poll(() => focused(page)).toBe("composer-message");
    const trail = await traceFocus(page);
    await page.keyboard.type(FAIL_QUESTION);
    await page.keyboard.press("Enter");
    const card = page.locator('[data-testid="failure-card"]');
    await card.waitFor({ timeout: 30_000 });
    expect(await card.locator('[data-testid="failure-error"]').innerText()).toContain(ROUTE_FAILURE);
    await card.locator('[data-testid="retry-plan"]').waitFor({ timeout: 15_000 });
    await expect.poll(() => focused(page), { timeout: 10_000, message: `focus after Enter: ${(await trail()).join(" > ")}` }).toBe("retry-step");
    expect(await filledButtons(page)).toEqual(["Retry this step"]);
    expect(await page.locator('[data-testid="composer-message"]').inputValue(), "the box was cleared by the send").toBe("");
    await shoot(page, engine, "send-focus-enter", watched);
    record.enter = await trail();
    // Enter does the card's primary: a replay, version 2, which fails the same way; its card takes focus in turn.
    const first = runIdOf(page);
    await page.keyboard.press("Enter");
    await expect.poll(() => runIdOf(page), { timeout: 20_000 }).not.toBe(first);
    await page.waitForSelector('[data-testid="run-status"][data-status="failed"]', { timeout: 30_000 });
    expect(await page.locator('[data-testid="turn-versions"]').innerText()).toMatch(/Branch 2 of 2/);
    await page.locator('[data-testid="failure-card"] [data-testid="retry-plan"]').last().waitFor({ timeout: 15_000 });
    await expect.poll(() => focused(page), { timeout: 10_000 }).toBe("retry-step");
    record.retried = await trail();
    await finish(watched);
  }, 120_000);

  it("typed in again after the send: the failure card never takes focus from the box, and the new words stay", async () => {
    const { watched, page } = await openPage("#/e/router");
    await page.waitForSelector('[data-testid="story-empty"]');
    await expect.poll(() => focused(page)).toBe("composer-message");
    const trail = await traceFocus(page);
    const box = page.locator('[data-testid="composer-message"]');
    await page.keyboard.type(FAIL_QUESTION);
    await page.keyboard.press("Enter");
    // The send went ahead (the box is cleared); then the next words are typed before the route fails (it takes 3 s).
    await expect.poll(() => box.inputValue(), { timeout: 10_000 }).toBe("");
    const next = "And the slow lane?";
    await page.keyboard.type(next);
    expect(await page.locator('[data-testid="failure-card"]').count(), "the words were typed before the turn failed").toBe(0);
    const card = page.locator('[data-testid="failure-card"]');
    await card.waitFor({ timeout: 30_000 });
    await card.locator('[data-testid="retry-plan"]').waitFor({ timeout: 15_000 });
    await page.waitForTimeout(1_000);
    expect(await focused(page), `focus: ${(await trail()).join(" > ")}`).toBe("composer-message");
    expect(await box.inputValue()).toBe(next);
    record.typing = await trail();
    await finish(watched);
  }, 120_000);

  it("⌘↵ in the JSON box, the turn fails: Retry this step takes focus from the box", async () => {
    const { watched, page } = await openPage("#/e/checkout");
    await fillRawInput(page, { customer: { name: "Ada" }, items: [{ sku: "A-1", qty: 1 }], priority: "normal", declineCard: true });
    expect(await focused(page)).toBe("run-input");
    const trail = await traceFocus(page);
    await page.keyboard.press("Control+Enter");
    const card = page.locator('[data-testid="failure-card"]');
    await card.waitFor({ timeout: 30_000 });
    expect(await card.locator('[data-testid="failure-error"]').innerText()).toContain(DECLINED);
    await card.locator('[data-testid="retry-plan"]').waitFor({ timeout: 15_000 });
    await expect.poll(() => focused(page), { timeout: 10_000, message: `focus after ⌘↵: ${(await trail()).join(" > ")}` }).toBe("retry-step");
    expect(await page.locator(S.runInput).count(), "the JSON box is still shown").toBe(1);
    record.json = await trail();
    await finish(watched);
  }, 120_000);
});
