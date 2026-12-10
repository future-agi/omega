// Chat keeps the newest message in view above the message box, at 1440 and 390 px on the built `omega dev` and its real
// worker (the Studio fixture's scripted `support` agent): right after a send the user's message is whole on screen, and
// once each reply settles the reply is whole on screen, its bottom at or above the composer's top. The transcript shows
// words, never internal ids (run, thread or tool call ids, the model id).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const SHOTS = process.env.STUDIO_E2E_SHOTS;

const MESSAGES = ["Where is my parcel #3301?", "The tracking page shows nothing.", "Please escalate this to a human."] as const;

describe.each([[1440, 900], [390, 844]] as const)("the newest Chat message in view at %i px", (width, height) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let watched: WatchedContext;
  let page: Page;
  const phone = width < 600;
  const shot = async (name: string) => { if (SHOTS !== undefined) await page.screenshot({ path: `${SHOTS}/r8-${name}-${String(width)}.png` }); };

  beforeAll(async () => {
    ws = await workspace(`chat-graph-r8-phone-reply-${width}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
    watched = await watchedContext(browser, { viewport: { width, height }, hasTouch: phone });
    page = await watched.context.newPage();
  }, 120_000);

  afterAll(async () => { await browser?.close(); killAllDevServers(); });

  // The last message of a role, the transcript and the composer, read once the layout has settled (two frames alike).
  const settled = async (role: "user" | "agent") => {
    const read = () => page.evaluate((who) => {
      const box = (el: Element | null | undefined) => {
        const r = el!.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      };
      const rows = document.querySelectorAll(`[data-testid="chat-message"][data-role="${who}"]`);
      return { message: box(rows[rows.length - 1]), transcript: box(document.querySelector('[data-testid="chat-transcript"]')), composer: box(document.querySelector('[data-testid="chat-composer"]')) };
    }, role);
    let last = await read();
    for (let tries = 0; tries < 20; tries += 1) {
      await page.waitForTimeout(150);
      const next = await read();
      if (JSON.stringify(next) === JSON.stringify(last)) return next;
      last = next;
    }
    return last;
  };

  it("shows each sent message and each settled reply whole above the composer, and no internal ids", async () => {
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("support")).click();
    await page.waitForSelector('[data-testid="chat-view"]');
    for (const [at, text] of MESSAGES.entries()) {
      await page.locator('[data-testid="chat-input"]').fill(text);
      await page.locator('[data-testid="chat-send"]').click();
      await page.waitForFunction((n) => document.querySelectorAll('[data-testid="chat-message"][data-role="user"]').length >= n, at + 1);
      const sent = await settled("user");
      expect(sent.message.top, `message ${at + 1} starts inside the transcript`).toBeGreaterThanOrEqual(sent.transcript.top - 1);
      expect(sent.message.bottom, `message ${at + 1} ends above the composer`).toBeLessThanOrEqual(sent.composer.top + 1);
      await page.waitForFunction((n) => document.querySelectorAll('[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]').length >= n, at + 1, { timeout: 30_000 });
      const reply = await settled("agent");
      await shot(`reply-${at + 1}`);
      expect(reply.message.top, `reply ${at + 1} starts inside the transcript`).toBeGreaterThanOrEqual(reply.transcript.top - 1);
      expect(reply.message.bottom, `reply ${at + 1} ends above the composer`).toBeLessThanOrEqual(reply.composer.top + 1);
    }

    const shown = await page.evaluate(() => {
      const transcript = document.querySelector<HTMLElement>('[data-testid="chat-transcript"]')!;
      const ids = [...transcript.querySelectorAll("[data-run-id]")].map((row) => row.getAttribute("data-run-id") ?? "");
      const thread = document.querySelector('[data-testid="chat-view"]')?.getAttribute("data-thread-id") ?? "";
      return { text: transcript.innerText, ids: [...ids, thread].filter((id) => id !== "") };
    });
    expect(shown.ids.length).toBeGreaterThan(MESSAGES.length);
    for (const id of shown.ids) expect(shown.text, `the transcript does not show ${id}`).not.toContain(id);
    expect(shown.text).not.toContain("support-function-deterministic");
    expect(watched.violations).toEqual([]);
  }, 180_000);
});
