// A real-user walk of Review (annotation queues): clicks and typing only, on the built omega dev and a copy of the
// Studio fixture project. Screenshots go to ./shots (WALK_PREFIX, default "fix"). Evidence class: deterministic
// fixture project, built dev server, real Chromium. Non-loopback requests are aborted and fail the walk.

import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { STUDIO_SELECTORS as S, waitForRunStatus } from "../../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "../harness.js";

const SHOTS = path.join(process.env.WALK_OUT ?? "/tmp/pq-walk", "annotation-queues", "shots");
const PREFIX = process.env.WALK_PREFIX ?? "fix";
const QUEUE = "triage";
const metrics: Record<string, unknown> = {};

describe("Review queues, walked as a person (chromium)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    ws = await workspace("walk-aq");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    writeFileSync(path.join(SHOTS, `${PREFIX}-metrics.json`), JSON.stringify(metrics, null, 2));
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  const sheet = (page: Page, name: string): Locator => page.getByRole("dialog", { name, exact: true });

  async function openPage(watched: WatchedContext, question?: string): Promise<Page> {
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.locator(S.entryRow("router")).click();
    await page.locator(S.field("/question")).waitFor();
    if (question !== undefined) {
      await page.locator(S.field("/question")).fill(question);
      await page.locator(S.runSubmit).click();
      await waitForRunStatus(page, "succeeded");
    }
    return page;
  }

  async function menu(page: Page, id: string): Promise<void> {
    await page.locator(S.turnMenu).last().click();
    await page.getByTestId(`turn-action-${id}`).click();
  }

  async function audit(page: Page, tag: string): Promise<void> {
    // Layout facts a screenshot can hide: sideways overflow and small tap targets inside the open dialog.
    metrics[tag] = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
      const root = document.documentElement;
      const small: string[] = [];
      for (const el of Array.from((dialog ?? document.body).querySelectorAll("button, a, input, select, textarea, summary"))) {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        if (box.height < 32 || box.width < 32) small.push(`${el.tagName.toLowerCase()}[${(el.getAttribute("data-testid") ?? el.textContent ?? "").trim().slice(0, 30)}] ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
      return {
        pageOverflowX: root.scrollWidth - root.clientWidth,
        dialogOverflowX: dialog === null ? null : dialog.scrollWidth - dialog.clientWidth,
        small
      };
    });
  }

  async function shot(page: Page, kind: "desktop" | "phone", n: string, name: string): Promise<void> {
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `${PREFIX}-${kind}-${n}-${name}.png`), fullPage: true });
    await audit(page, `${kind}-${n}-${name}`);
  }

  it("desktop 1440x900: empty queue list to review done to deleting a queue", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const D = (page: Page, n: string, name: string) => shot(page, "desktop", n, name);
    try {
      // Three runs, each a fresh page visit, as a person would run the agent a few times.
      let page = await openPage(watched, "Which lane?");
      await page.close();
      page = await openPage(watched, "Where does this go?");
      await page.close();
      page = await openPage(watched, "Which queue is fastest?");
      await D(page, "00", "runs-done-menu-closed");

      // Empty state.
      await page.locator(S.turnMenu).last().click();
      await D(page, "00b", "menu-open");
      await page.getByTestId("turn-action-review").click();
      const review = sheet(page, "Review");
      await review.waitFor();
      await review.getByText("No review queues.").waitFor();
      await D(page, "01", "review-empty");

      // A bad name.
      await review.getByTestId("queues-new").click();
      await review.getByTestId("queue-name").fill("!bad name");
      await review.getByTestId("queue-create").click();
      await review.getByRole("alert").waitFor();
      expect(await review.getByRole("alert").innerText()).toContain("letters, digits");
      await D(page, "02", "bad-name");

      // A good one.
      await review.getByTestId("queue-name").fill(QUEUE);
      await review.getByTestId("queue-description").fill("Routing answers to check");
      await review.getByTestId("queue-instructions").fill("Open each run. Thumbs up if the lane matches the question, thumbs down if not.");
      await D(page, "03", "form-filled");
      await review.getByTestId("queue-create").click();
      await review.getByTestId("queues-row").filter({ hasText: QUEUE }).waitFor();
      await D(page, "04", "queue-created");
      await review.getByTestId("queues-close").click();

      // Runs sheet: tick and add.
      await menu(page, "runs");
      const runs = sheet(page, "Runs");
      await runs.getByTestId("runs-row").first().waitFor();
      expect(await runs.getByTestId("runs-row").count()).toBe(3);
      await D(page, "05", "runs-list");
      const ticks = runs.getByTestId("runs-select");
      await ticks.nth(0).check();
      await ticks.nth(1).check();
      await runs.getByTestId("runs-add-selected").waitFor();
      await D(page, "06", "runs-ticked");
      await runs.getByTestId("aq-add").click();
      await runs.getByTestId("runs-notice").waitFor();
      expect(await runs.getByTestId("runs-notice").innerText()).toContain("Added 2 to triage."); // the notice names the queue the runs went to
      await D(page, "07", "runs-added");
      // One already queued plus one new.
      await ticks.nth(0).check();
      await ticks.nth(2).check();
      await runs.getByTestId("aq-add").click();
      await expect.poll(() => runs.getByTestId("runs-notice").innerText()).toContain("Added 1 to triage."); // the notice names the queue
      expect(await runs.getByTestId("runs-notice").innerText()).toContain("1 was already in it."); // the notice says "already in it" about the chosen queue
      await D(page, "08", "runs-skipped-words");
      await runs.getByTestId("runs-close").click();

      // Reviewer.
      await menu(page, "review");
      await review.getByTestId("queues-row").filter({ hasText: QUEUE }).waitFor();
      await D(page, "09", "review-list-counts");
      await review.getByTestId("queue-review").click();
      await review.getByTestId("reviewer-claim").waitFor();
      await D(page, "10", "reviewer-before-claim");
      await review.getByTestId("reviewer-claim").click();
      await review.getByTestId("reviewer-output").waitFor();
      expect(await review.getByTestId("reviewer-output").innerText()).toBe('{"route":"fast"}');
      await D(page, "11", "reviewer-run");
      // Done with nothing entered.
      await review.getByTestId("reviewer-done").click();
      await review.getByTestId("reviewer-problem").waitFor();
      await D(page, "12", "reviewer-empty-done");
      await review.getByTestId("reviewer-up").click();
      await review.getByTestId("reviewer-note").fill("Right lane.");
      await D(page, "13", "reviewer-feedback-filled");
      await review.getByTestId("reviewer-done").click();
      await expect.poll(() => review.getByTestId("reviewer-session").innerText()).toContain("1");
      await review.getByTestId("reviewer-output").waitFor();
      await D(page, "14", "reviewer-second-run");
      // Keyboard: 1 for thumbs up, then a comment, then Ctrl+Enter.
      // No click first: a person presses 1 straight after the run appears.
      await page.keyboard.press("1");
      expect(await review.getByTestId("reviewer-up").getAttribute("aria-pressed")).toBe("true");
      await review.getByTestId("reviewer-note").click();
      await page.keyboard.type("Fine by keyboard.");
      await page.keyboard.press("Control+Enter");
      await expect.poll(() => review.getByTestId("reviewer-session").innerText()).toContain("2");
      await review.getByTestId("reviewer-output").waitFor();
      await review.getByTestId("reviewer-down").click();
      await review.getByTestId("reviewer-note").fill("Wrong lane. Check the router prompt.");
      await review.getByTestId("reviewer-done").click();
      await review.getByTestId("reviewer-empty").waitFor();
      expect(await review.getByTestId("reviewer-notice").innerText()).not.toContain("Next run");
      await D(page, "15", "reviewer-nothing-waiting");
      await review.getByTestId("reviewer-back").click();
      await review.getByTestId("queues-row").filter({ hasText: QUEUE }).waitFor();
      await D(page, "16", "review-list-after");
      await review.getByTestId("queues-close").click();

      // The run record.
      await menu(page, "runs");
      await runs.getByTestId("runs-row").first().click();
      const record = page.getByTestId("audit-drawer");
      await record.waitFor();
      await page.waitForTimeout(800);
      await D(page, "17", "run-record");
      const recordText = await record.innerText();
      metrics["run-record-text"] = recordText.slice(0, 1500);
      await page.keyboard.press("Escape");

      // One more run, added from its own menu; then try to delete the queue while it waits.
      await page.locator(S.field("/question")).fill("One more thing?");
      await page.locator(S.runSubmit).click();
      await expect.poll(() => page.locator(S.turnMenu).count()).toBe(2);
      await waitForRunStatus(page, "succeeded");
      await menu(page, "add-to-queue");
      const add = sheet(page, "Add to review queue");
      await add.getByTestId("aq-add").waitFor();
      await D(page, "18", "add-to-queue-sheet");
      await add.getByTestId("aq-add").click();
      await add.getByTestId("aq-result").waitFor();
      await D(page, "19", "add-to-queue-result");
      await add.getByTestId("aq-close").click();

      await menu(page, "review");
      const row = review.getByTestId("queues-row").filter({ hasText: QUEUE });
      await row.getByTestId("queue-delete").click();
      await D(page, "20", "delete-confirm");
      // One confirm: a queue with runs waiting is removed by the first Delete queue (no refusal, no Delete anyway).
      await row.getByTestId("queue-delete-keep").click();
      await D(page, "22", "delete-kept");
      await row.getByTestId("queue-delete").click();
      await row.getByTestId("queue-delete-confirm").click();
      await row.waitFor({ state: "detached" });
      await review.getByText("No review queues.").waitFor();
      await D(page, "23", "queue-deleted");

      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    } finally { await watched.context.close(); }
  }, 240_000);

  it("phone 390x844: the key steps", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const P = (page: Page, n: string, name: string) => shot(page, "phone", n, name);
    try {
      const page = await openPage(watched, "Which lane?");
      await menu(page, "review");
      const review = sheet(page, "Review");
      await review.getByText("No review queues.").waitFor();
      await P(page, "01", "review-empty");
      await review.getByTestId("queues-new").click();
      await review.getByTestId("queue-name").fill("!bad name");
      await review.getByTestId("queue-create").click();
      await review.getByRole("alert").waitFor();
      await P(page, "02", "bad-name");
      await review.getByTestId("queue-name").fill("phone-queue");
      await review.getByTestId("queue-instructions").fill("Check the lane. A long instruction line that must wrap on a narrow screen without clipping.");
      await review.getByTestId("queue-create").click();
      await review.getByTestId("queues-row").filter({ hasText: "phone-queue" }).waitFor();
      await P(page, "03", "queue-created");
      await review.getByTestId("queues-close").click();

      await menu(page, "runs");
      const runs = sheet(page, "Runs");
      await runs.getByTestId("runs-row").first().waitFor();
      await P(page, "04", "runs-list");
      await runs.getByTestId("runs-select").first().check();
      await runs.getByTestId("aq-select").waitFor();
      await runs.getByTestId("aq-select").selectOption({ label: "phone-queue" });
      await P(page, "05", "runs-ticked");
      await runs.getByTestId("aq-add").click();
      await runs.getByTestId("runs-notice").waitFor();
      await P(page, "06", "runs-added");
      await runs.getByTestId("runs-close").click();

      await menu(page, "review");
      await review.getByTestId("queues-row").filter({ hasText: "phone-queue" }).getByTestId("queue-review").click();
      await review.getByTestId("reviewer-claim").click();
      await review.getByTestId("reviewer-output").waitFor();
      await P(page, "07", "reviewer-run");
      await review.getByTestId("reviewer-up").click();
      await review.getByTestId("reviewer-note").fill("Good.");
      await P(page, "08", "reviewer-filled");
      await review.getByTestId("reviewer-done").click();
      await review.getByTestId("reviewer-empty").waitFor();
      await P(page, "09", "reviewer-nothing-waiting");
      await review.getByTestId("queues-close").click();

      await menu(page, "runs");
      await runs.getByTestId("runs-row").first().click();
      await page.getByTestId("audit-drawer").waitFor();
      await page.waitForTimeout(800);
      await P(page, "10", "run-record");
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    } finally { await watched.context.close(); }
  }, 240_000);
});
