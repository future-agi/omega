// Iteration r2 of the real-user walk of Review (annotation queues): clicks and typing only, on the built omega dev and
// a copy of the Studio fixture project. Shots go to ./r2 (full page). Evidence class: deterministic fixture project,
// built dev server, real Chromium. Non-loopback requests are aborted and fail the walk.

import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { STUDIO_SELECTORS as S, waitForRunStatus } from "../../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "../harness.js";

const SHOTS = path.join(process.env.WALK_OUT ?? "/tmp/pq-walk", "annotation-queues", "r2");
const QUEUE = "triage";
const QUESTIONS = ["Which lane for a refund?", "Where does this go?", "Which queue is fastest?", "Is the lane free tonight?"];
const metrics: Record<string, unknown> = {};

describe("Review queues r2, walked as a person (chromium)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    mkdirSync(SHOTS, { recursive: true });
    ws = await workspace("walk-aq-r2");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    writeFileSync(path.join(SHOTS, "r2-metrics.json"), JSON.stringify(metrics, null, 2));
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
    metrics[tag] = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
      const root = document.documentElement;
      const small: string[] = [];
      for (const el of Array.from((dialog ?? document.body).querySelectorAll("button, a, input, select, textarea, summary"))) {
        const box = el.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        if (box.height < 32 || box.width < 32) small.push(`${el.tagName.toLowerCase()}[${(el.getAttribute("data-testid") ?? el.textContent ?? "").trim().slice(0, 30)}] ${Math.round(box.width)}x${Math.round(box.height)}`);
      }
      return { pageOverflowX: root.scrollWidth - root.clientWidth, dialogOverflowX: dialog === null ? null : dialog.scrollWidth - dialog.clientWidth, small };
    });
  }

  async function shot(page: Page, kind: "desktop" | "phone", n: string, name: string): Promise<void> {
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `r2-${kind}-${n}-${name}.png`), fullPage: true });
    await audit(page, `${kind}-${n}-${name}`);
  }

  /** The run the reviewer is reading, by its input line. */
  const reading = (review: Locator) => review.getByTestId("reviewer-input").innerText();

  async function makeQueue(review: Locator, name: string): Promise<void> {
    await review.getByTestId("queues-new").click();
    await review.getByTestId("queue-name").fill(name);
    await review.getByTestId("queue-instructions").fill("Open each run. Rate the lane and the wording.");
  }

  it("desktop 1440x900: the seven goals", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const D = (page: Page, n: string, name: string) => shot(page, "desktop", n, name);
    try {
      let page: Page | undefined;
      for (const question of QUESTIONS) {
        if (page !== undefined) await page.close();
        page = await openPage(watched, question);
      }
      if (page === undefined) throw new Error("no page");

      // Goal 1: create a queue, say what to rate.
      await menu(page, "review");
      const review = sheet(page, "Review");
      await review.getByText("No review queues.").waitFor();
      await D(page, "01", "review-empty");
      await makeQueue(review, QUEUE);
      await review.getByTestId("criterion-label").first().fill("Lane choice");
      await D(page, "02", "form-first-criterion");
      await review.getByTestId("criterion-add").click();
      await review.getByTestId("criterion-label").nth(1).fill("Answer wording");
      await review.getByTestId("criterion-scale").nth(1).selectOption("1-5");
      await D(page, "03", "form-two-criteria");
      await review.getByTestId("queue-create").click();
      await review.getByTestId("queues-row").filter({ hasText: QUEUE }).waitFor();
      expect(await review.getByTestId("queues-row").filter({ hasText: QUEUE }).innerText()).toMatch(/1 to 5/);
      await D(page, "04", "queue-created");
      await review.getByTestId("queues-close").click();

      // Goal 2: add finished runs from the runs list.
      await menu(page, "runs");
      const runs = sheet(page, "Runs");
      await runs.getByTestId("runs-row").first().waitFor();
      expect(await runs.getByTestId("runs-row").count()).toBe(4);
      await D(page, "05", "runs-list");
      const rowText = await runs.getByTestId("runs-row").first().innerText();
      expect(rowText).toContain(QUESTIONS[3]);
      expect(rowText).not.toMatch(/\d{4}-\d\d-\d\dT/);
      const ticks = runs.getByTestId("runs-select");
      for (const i of [0, 1, 2]) await ticks.nth(i).check();
      await D(page, "06", "runs-ticked");
      await runs.getByTestId("aq-add").click();
      await runs.getByTestId("runs-notice").waitFor();
      expect(await runs.getByTestId("runs-notice").innerText()).toContain("Added 3");
      await expect.poll(() => runs.getByTestId("runs-queued").count()).toBe(3);
      expect(await runs.getByTestId("runs-queued").first().innerText()).toContain(`In ${QUEUE}`);
      await D(page, "07", "runs-added-in-queue-mark");
      // An already-queued run cannot be added twice.
      await ticks.nth(0).check();
      await runs.getByTestId("aq-already").waitFor();
      expect(await runs.getByTestId("aq-add").isDisabled()).toBe(true);
      await D(page, "08", "already-queued-blocked");
      await ticks.nth(3).check();
      await runs.getByTestId("aq-add").click();
      await expect.poll(() => runs.getByTestId("runs-queued").count()).toBe(4);
      await D(page, "09", "fourth-added");
      await runs.getByTestId("runs-close").click();

      // Goal 3: review the next item, a rating on each criterion and a note.
      await menu(page, "review");
      await review.getByTestId("queues-row").filter({ hasText: QUEUE }).waitFor();
      await D(page, "10", "review-list-counts");
      await review.getByTestId("queue-review").click();
      await review.getByTestId("reviewer-claim").waitFor();
      await D(page, "11", "reviewer-before-claim");
      await review.getByTestId("reviewer-claim").click();
      await review.getByTestId("reviewer-output").waitFor();
      const first = await reading(review);
      await D(page, "12", "reviewer-run");
      await review.getByTestId("reviewer-done").click();
      await review.getByTestId("reviewer-problem").waitFor();
      await D(page, "13", "reviewer-empty-done");
      await review.getByTestId("reviewer-key-up").first().click();
      await review.locator("label.reviewer-step").nth(3).click();
      await review.getByTestId("reviewer-key-comment").nth(1).fill("Clear enough.");
      await review.getByTestId("reviewer-note").fill("Router prompt is fine for refunds.");
      await D(page, "14", "reviewer-rated");
      await review.getByTestId("reviewer-done").click();
      await expect.poll(() => review.getByTestId("reviewer-session").innerText()).toContain("1");
      await review.getByTestId("reviewer-output").waitFor();
      expect(await review.getByTestId("reviewer-notice").innerText()).toContain("Saved");
      await D(page, "15", "reviewer-after-done");

      // Goal 4: skip twice, each a different run, reach the end, reopen a skipped one, finish it.
      const second = await reading(review);
      expect(second).not.toBe(first);
      await review.getByTestId("reviewer-skip").click();
      await expect.poll(() => reading(review)).not.toBe(second);
      const third = await reading(review);
      await D(page, "16", "skipped-once");
      await review.getByTestId("reviewer-skip").click();
      await expect.poll(() => reading(review)).not.toBe(third);
      const fourth = await reading(review);
      expect(new Set([first, second, third, fourth]).size).toBe(4);
      await D(page, "17", "skipped-twice");
      await review.getByTestId("reviewer-skipped-toggle").click();
      await review.getByTestId("reviewer-skipped-list").waitFor();
      await D(page, "18", "skipped-list-open");
      await review.getByTestId("reviewer-skipped-toggle").click();
      await review.getByTestId("reviewer-skip").click();
      await review.getByTestId("reviewer-end").waitFor();
      await D(page, "19", "end-of-queue");
      expect(await review.getByTestId("reviewer-review-skipped").count()).toBe(3);
      await review.getByTestId("reviewer-review-skipped").first().click();
      await review.getByTestId("reviewer-output").waitFor();
      const reopened = await reading(review);
      expect([second, third, fourth]).toContain(reopened);
      await D(page, "20", "skipped-reopened");
      await review.getByTestId("reviewer-key-down").first().click();
      await review.locator("label.reviewer-step").nth(1).click();
      await review.getByTestId("reviewer-done").click();
      await expect.poll(() => review.getByTestId("reviewer-session").innerText()).toContain("2");
      await review.getByTestId("reviewer-end").waitFor();
      await D(page, "21", "skipped-finished-back-at-end");
      // Finish the remaining two skipped runs so the queue is clear.
      for (const n of ["3", "4"]) {
        await review.getByTestId("reviewer-review-skipped").first().click();
        await review.getByTestId("reviewer-output").waitFor();
        await review.getByTestId("reviewer-key-up").first().click();
        await review.locator("label.reviewer-step").nth(4).click();
        await review.getByTestId("reviewer-done").click();
        await expect.poll(() => review.getByTestId("reviewer-session").innerText()).toContain(n);
        await review.getByTestId("reviewer-empty").or(review.getByTestId("reviewer-end")).first().waitFor();
      }
      await D(page, "22", "all-reviewed");
      await review.getByTestId("reviewer-back").click();
      await review.getByTestId("queues-row").filter({ hasText: QUEUE }).waitFor();
      await D(page, "23", "review-list-after");
      await review.getByTestId("queues-close").click();

      // Goal 5: the feedback on the run.
      await page.waitForTimeout(300);
      const summary = page.getByRole("complementary", { name: "Review", exact: true });
      await summary.first().waitFor();
      await summary.first().scrollIntoViewIfNeeded();
      metrics["summary-count-in-thread"] = await summary.count();
      expect(await summary.first().innerText()).toContain("Reviewed");
      await D(page, "24", "thread-with-summary");
      await menu(page, "runs");
      await runs.getByTestId("runs-row").first().click();
      const record = page.getByTestId("audit-drawer");
      await record.waitFor();
      await page.waitForTimeout(800);
      await D(page, "25", "run-record");
      metrics["run-record-text"] = (await record.innerText()).slice(0, 2500);
      expect(await record.getByRole("region", { name: "Feedback" }).innerText()).not.toMatch(/\d{4}-\d\d-\d\dT/);
      await page.keyboard.press("Escape");

      // Goal 6: delete a queue that still has items.
      await menu(page, "review");
      await makeQueue(review, "spare");
      await review.getByTestId("queue-create").click();
      await review.getByTestId("queues-row").filter({ hasText: "spare" }).waitFor();
      await review.getByTestId("queues-close").click();
      await page.locator(S.field("/question")).fill("One more thing?");
      await page.locator(S.runSubmit).click();
      await expect.poll(() => page!.locator(S.turnMenu).count()).toBe(2);
      await waitForRunStatus(page, "succeeded");
      await menu(page, "add-to-queue");
      const add = sheet(page, "Add to review queue");
      await add.getByTestId("aq-select").selectOption({ label: "spare" });
      await D(page, "26", "add-to-queue-sheet");
      await add.getByTestId("aq-add").click();
      await add.getByTestId("aq-result").waitFor();
      await D(page, "27", "add-to-queue-result");
      await add.getByTestId("aq-close").click();
      await menu(page, "review");
      const row = review.getByTestId("queues-row").filter({ hasText: "spare" });
      await row.getByTestId("queue-delete").click();
      await D(page, "28", "delete-confirm");
      // One confirm: the panel itself says waiting runs leave the queue, and the first Delete queue removes it (no refusal step).
      metrics["delete-refusal"] = await row.getByRole("group", { name: "Confirm delete" }).innerText();
      await row.getByTestId("queue-delete-confirm").click();
      await row.waitFor({ state: "detached" });
      await D(page, "30", "queue-deleted");

      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    } finally { await watched.context.close(); }
  }, 360_000);

  it("phone 390x844: review one item", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const P = (page: Page, n: string, name: string) => shot(page, "phone", n, name);
    try {
      const page = await openPage(watched, QUESTIONS[0]);
      await menu(page, "review");
      const review = sheet(page, "Review");
      await review.getByTestId("queues-new").waitFor();
      await P(page, "01", "review-list");
      await makeQueue(review, "phone-queue");
      await review.getByTestId("criterion-label").first().fill("Lane choice");
      await review.getByTestId("criterion-add").click();
      await review.getByTestId("criterion-label").nth(1).fill("Answer wording");
      await review.getByTestId("criterion-scale").nth(1).selectOption("1-5");
      await P(page, "02", "form-two-criteria");
      await review.getByTestId("queue-create").click();
      await review.getByTestId("queues-row").filter({ hasText: "phone-queue" }).waitFor();
      await P(page, "03", "queue-created");
      await review.getByTestId("queues-close").click();

      await menu(page, "runs");
      const runs = sheet(page, "Runs");
      await runs.getByTestId("runs-row").first().waitFor();
      await P(page, "04", "runs-list");
      await runs.getByTestId("runs-select").first().check();
      await runs.getByTestId("aq-add").click();
      await runs.getByTestId("runs-notice").waitFor();
      await P(page, "05", "runs-added");
      await runs.getByTestId("runs-close").click();

      await menu(page, "review");
      await review.getByTestId("queues-row").filter({ hasText: "phone-queue" }).getByTestId("queue-review").click();
      await review.getByTestId("reviewer-claim").click();
      await review.getByTestId("reviewer-output").waitFor();
      await P(page, "06", "reviewer-run");
      await review.getByTestId("reviewer-key-up").first().tap();
      await review.locator("label.reviewer-step").nth(3).click();
      await review.getByTestId("reviewer-key-comment").first().fill("Good.");
      await review.getByTestId("reviewer-note").fill("Fine.");
      await P(page, "07", "reviewer-rated");
      const done = review.getByTestId("reviewer-done");
      await done.scrollIntoViewIfNeeded();
      const box = await done.boundingBox();
      metrics["phone-done-box"] = box;
      expect(box !== null && box.y + box.height <= 844 && box.x >= 0 && box.x + box.width <= 390).toBe(true);
      await P(page, "08", "reviewer-done-visible");
      await done.tap();
      await review.getByTestId("reviewer-empty").waitFor();
      await P(page, "09", "reviewer-nothing-waiting");
      await review.getByTestId("queues-close").click();
      await page.waitForTimeout(300);
      await page.getByRole("complementary", { name: "Review", exact: true }).first().waitFor();
      await P(page, "10", "thread-with-summary");
      metrics["phone-page-overflow-x"] = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(metrics["phone-page-overflow-x"]).toBe(0);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    } finally { await watched.context.close(); }
  }, 240_000);
});
