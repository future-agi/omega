// Lane U1, S1, LIVE (STUDIO-10X §14 "Live" mode, §7 minute 0:00-0:15): Home on the real samples (the support-desk
// project lane L5 ships), with the Support sample answering on vertex:gemini-3.5-flash. Labelled live: it runs only
// with STUDIO_LIVE=1, Google credentials in GOOGLE_APPLICATION_CREDENTIALS (passed to omega dev alone, never to the
// browser), and the samples at STUDIO_SAMPLES_DIR (default packages/studio/samples/support-desk); otherwise it is
// skipped. One engine (the first of STUDIO_E2E_ENGINES): it pays for model calls (two short Gemini Flash calls).
//  1. Home lists the four samples in manifest order; Support's chips are its schema's examples, and focus starts in its
//     ask box; no id, axe clean, no horizontal scroll at 390.
//  2. Support's third example sent from the keyboard (its card focused, then 3: as a click on the chip "Where is my
//     order A-1003?") starts a conversation named by it and opens it; the run
//     ends Done on the live model and its answer names the order. Back on Home, Recent lists it by what was asked and
//     the card says it ran just now.

import { cpSync, existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, linkProjectModules, REPO, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";
import { axeFindings, countControls, idsShown, shoot } from "./u1-support.js";

const SAMPLES = process.env.STUDIO_SAMPLES_DIR ?? path.join(REPO, "packages", "studio", "samples", "support-desk");
const CREDENTIALS = process.env.GOOGLE_APPLICATION_CREDENTIALS;
const LIVE = process.env.STUDIO_LIVE === "1" && CREDENTIALS !== undefined && existsSync(CREDENTIALS) && existsSync(path.join(SAMPLES, "omega.studio.json"));
const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const QUESTION = "Where is my order A-1003?";
const engine = e2eEngines()[0]!;

describe.skipIf(!LIVE)(`U1 Home LIVE in ${engine} (the samples on vertex:gemini-3.5-flash)`, () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace(`u1-live-${engine}`);
    const project = path.join(ws.dir, "support-desk");
    cpSync(SAMPLES, project, { recursive: true, filter: (source) => !source.includes(`${path.sep}.omega`) && !source.endsWith("node_modules") });
    linkProjectModules(project);
    dev = await startDev(project, { ...ws.env, GOOGLE_APPLICATION_CREDENTIALS: CREDENTIALS });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(HOME_READY);
    return { watched, page };
  }
  const clean = (watched: WatchedContext) => {
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  };

  it("Home lists the four samples; Support's chips are its declared examples; focus in its ask box; calm", async () => {
    const { watched, page } = await open();
    const cards = await page.locator('[data-testid="agent-card"]').evaluateAll((items) => items.map((item) => item.getAttribute("data-entry-id")));
    expect(cards).toEqual(["support", "research-team", "order-router", "draft-review"]);
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("ask-support");
    const chips = await page.locator('[data-testid="agent-card"][data-entry-id="support"] [data-testid="example-chip"]').allTextContents();
    expect(chips.map((chip) => chip.trim())).toEqual(["My order A-1001 never arrived", "My mugs from order A-1002 arrived broken. Can I get my money back?", QUESTION]);
    expect(await idsShown(page)).toEqual([]);
    expect((await countControls(page)).count).toBeLessThanOrEqual(14);
    expect(await axeFindings(page), "axe on Home with the samples").toEqual([]);
    const shot = await shoot(page, engine, "live-home-samples", watched);
    expect(shot.narrowScroll, "scrollWidth at 390").toBeLessThanOrEqual(390);
    clean(watched);
  }, 90_000);

  it("3 on Support's card sends its third example live: the conversation is named by it, ends Done, and its answer names the order", async () => {
    const { watched, page } = await open();
    // From the keyboard, as §6.2 has it: ↓ then ↑ puts focus on Support's card, and 3 sends its third example.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    expect(await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.entryId)).toBe("support");
    expect((await page.locator('[data-testid="agent-card"][data-entry-id="support"] [data-testid="example-chip"][data-key="3"]').getAttribute("title"))).toBe(QUESTION);
    await page.keyboard.press("3");
    await page.waitForFunction(() => /^#\/t\/thread_/.test(window.location.hash));
    const threadId = decodeURIComponent(new URL(page.url()).hash.match(/^#\/t\/([^?]+)/)![1]!);
    const thread = await dev.api(`/studio/v1/threads/${encodeURIComponent(threadId)}`);
    expect(thread).toMatchObject({ entryId: "support", name: QUESTION });
    const runId = thread.lastRunId as string;
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status, { timeout: 120_000, interval: 1_000 })
      .toMatch(/^(succeeded|failed|waiting|paused|interrupted|cancelled)$/);
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    expect(run.status, `live run ended ${run.status}: ${JSON.stringify(run.error ?? null)}`).toBe("succeeded");
    expect(run.steps[0].input).toEqual({ message: QUESTION });
    expect(JSON.stringify(run.output)).toContain("A-1003");
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: 15_000 });
    await shoot(page, engine, "live-support-answered", watched);
    await page.locator('[data-testid="brand"]').click();
    const row = page.locator(`[data-testid="recent-row"][data-thread-id="${threadId}"]`);
    await row.waitFor({ timeout: 15_000 });
    expect((await row.textContent())?.replace(/\s+/g, " ")).toMatch(new RegExp(`Done\\s*Support\\s*${QUESTION.replace(/\?/g, "\\?")}\\s*just now\\s*1 turn`));
    expect((await page.locator('[data-testid="agent-card"][data-entry-id="support"] [data-testid="agent-foot"]').textContent())?.replace(/\s+/g, " ").trim())
      .toBe("Last run just now · Done");
    expect(await idsShown(page)).toEqual([]);
    await shoot(page, engine, "live-home-after", watched);
    clean(watched);
  }, 180_000);
});
