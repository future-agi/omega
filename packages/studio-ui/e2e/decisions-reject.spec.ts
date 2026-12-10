// Rejecting one of two waiting questions, and an answer form's required fields (Chromium, the BUILT `omega dev`, the Studio
// fixture's `approval-pair` and `wait-answer`; scripted, no model, not a live-provider run). Rejecting fails the run, so the
// form says that before the click; the rejected step reads Rejected (story rows, the map's outline), never Failed; the
// other question keeps what was typed for it on its card; an answer form says what it needs.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

describe("rejecting one of two questions, and answer fields that are required", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace("decisions-reject");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const open = async (entry: string, input: unknown, width: number, height: number): Promise<{ page: Page; close: () => Promise<void> }> => {
    const run = await dev.api<{ id: string }>("/studio/v1/runs", { entry, input });
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"]');
    await page.evaluate(([id, name]) => { window.location.hash = `#/e/${name}?run=${encodeURIComponent(id!)}`; }, [run.id, entry]);
    await page.waitForSelector('[data-testid="decision"]');
    await page.waitForTimeout(1500);
    return { page, close: () => watched.context.close() };
  };
  // Set STUDIO_WALK_DIR to keep a picture of each step (kept outside the repository).
  const shot = async (page: Page, name: string) => {
    const dir = process.env.STUDIO_WALK_DIR;
    if (dir !== undefined) await page.screenshot({ path: `${dir}/${name}.png`, fullPage: false });
  };
  const shownId = (page: Page) => page.locator('[data-testid="decision"]').first().getAttribute("data-interrupt-id");
  const reason = (page: Page) => page.locator('[data-testid="decision"] [data-testid="decision-reason"]').first();
  const showOther = async (page: Page) => {
    const before = await shownId(page);
    await page.locator('[data-testid="decision-choice"]:not([aria-current="true"])').first().click();
    await page.waitForFunction((id) => document.querySelector('[data-testid="decision"]')?.getAttribute("data-interrupt-id") !== id, before);
    return before;
  };

  it.each([[1440, 900], [390, 844]])("at %i: the confirm says the run ends, backing out keeps both drafts, confirming rejects and the other draft stays on its withdrawn card", async (width, height) => {
    const { page, close } = await open("approval-pair", { order: `R-${width}` }, width, height);
    await page.waitForSelector('[data-testid="decision-choice"]');
    const first = await shownId(page);
    await reason(page).fill("Refund is over the limit");
    await showOther(page);
    await reason(page).fill("Discount is fine for a repeat customer");
    // Back to the first question and reject it.
    await page.locator(`[data-testid="decision-choice"][data-interrupt-id="${first}"]`).click();
    await page.waitForFunction((id) => document.querySelector('[data-testid="decision"]')?.getAttribute("data-interrupt-id") === id, first);
    await page.locator('[data-testid="decision"] [data-testid="decision-reject"]').first().click();
    const confirm = page.locator('[data-testid="decision-reject-confirm-line"]');
    await confirm.waitFor();
    await shot(page, `${width}-reject-confirm`);
    expect((await confirm.innerText()).includes("Rejecting ends this run; the other question will not be answered."), "decision-reject-confirm-line: what rejecting ends").toBe(true);
    // It names what it cancels.
    expect((await confirm.innerText()).includes("Discount is cancelled with it."), "decision-reject-confirm-line: the other question named").toBe(true);
    const fit = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
    expect(fit.scroll).toBeLessThanOrEqual(fit.inner);
    // Both buttons are easy to hit.
    for (const id of ["decision-reject-confirm", "decision-reject-cancel"]) {
      const box = await page.locator(`[data-testid="${id}"]`).boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(width < 800 ? 44 : 28);
    }
    // Back out: nothing was sent, the reason is where it was.
    await page.locator('[data-testid="decision-reject-cancel"]').click();
    expect(await confirm.count()).toBe(0);
    expect(await reason(page).inputValue() === "Refund is over the limit", "reject reason: kept").toBe(true);
    expect((await page.locator('[data-testid="decisions-waiting"]').innerText()).includes("2 waiting"), "decisions-waiting: two").toBe(true);
    // Confirm: the run is rejected at that step.
    await page.locator('[data-testid="decision"] [data-testid="decision-reject"]').first().click();
    await page.locator('[data-testid="decision-reject-confirm"]').click();
    await page.waitForFunction(() => document.body.innerText.includes("Rejected at"), undefined, { timeout: 30_000 });
    await shot(page, `${width}-rejected-turn`);
    const body = await page.locator("body").innerText();
    expect(/Rejected at Refund by you: Refund is over the limit/.test(body), "body: the rejected-at line with its reason").toBe(true);
    // The turn's steps and the map's outline say Rejected, never Failed, for the rejected step.
    const rows = await page.locator('[data-testid="step-row"], .step-row').allInnerTexts();
    expect(rows.join("\n").includes("Rejected"), "step-row: the rejected state").toBe(true);
    expect(/^Failed:?$/m.test(body), "body: no failed line").toBe(false);
    const outline = await page.locator('[data-testid="outline"]').innerText();
    expect(outline.includes("refund, approval, Rejected"), "outline: the refund step rejected").toBe(true);
    expect(outline.includes("Failed"), "outline: no failed state").toBe(false);
    // The other question was withdrawn with the run; what was typed for it is still there, and Clear forgets it.
    const kept = page.locator('[data-testid="decision-kept-draft"]');
    await kept.waitFor({ timeout: 15_000 });
    await kept.scrollIntoViewIfNeeded();
    await shot(page, `${width}-withdrawn-draft`);
    expect((await kept.innerText()).includes("Discount is fine for a repeat customer"), "decision-kept-draft: what was typed").toBe(true);
    // The withdrawn card says the rejection ended the turn, not that the turn failed.
    expect((await page.locator('[data-testid="decision-withdrawn"]').innerText()).includes("Nothing to decide: rejecting Refund ended this turn at"), "decision-withdrawn: the rejection ended the turn").toBe(true);
    await page.locator('[data-testid="decision-kept-clear"]').click();
    expect(await page.locator('[data-testid="decision-kept-draft"]').count()).toBe(0);
    await close();
  }, 120_000);

  it.each([[1440, 900], [390, 844]])("at %i: an answer form marks its required fields and a send with them empty names them", async (width, height) => {
    const { page, close } = await open("wait-answer", { ask: "Which plan?" }, width, height);
    const form = page.locator('[data-testid="wait-form"]').first();
    await form.waitFor();
    const required = await form.locator('[aria-required="true"]').count();
    expect(required).toBeGreaterThan(0);
    expect((await form.innerText()).includes("(required)"), "wait-form: a required mark").toBe(true);
    await shot(page, `${width}-answer-required`);
    await form.locator('[data-testid="decision-answer"]').click();
    await shot(page, `${width}-answer-missing`);
    const problem = await form.innerText();
    expect(/Fill in|Choose/.test(problem), "wait-form: the missing answer said").toBe(true);
    if (required > 1) expect(problem.includes("Not sent:"), "wait-form: the not-sent line").toBe(true);
    await close();
  }, 120_000);
});
