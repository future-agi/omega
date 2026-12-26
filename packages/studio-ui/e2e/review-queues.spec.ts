// Review queues from the Runs page, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT
// `omega dev` with a temp HOME/XDG (harness.ts), on the fixture project; no model.
//
//   Runs: a run that waits for an approval is left out of the queue in words; "Start reviewing" opens the reviewer
//   the reviewer, opened where no agent's page is: "Open the full run" opens the record over it, and the note stays
//   a run that waits all the same (added by a program): no answer and nothing to rate, until it has ended
//   a rating given and removed in the record shows and goes under the answer at once

import path from "node:path";
import { rm } from "node:fs/promises";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

describe.each(e2eEngines())("review queues, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let done = "";
  let waits = "";

  const statusOf = async (id: string): Promise<string> =>
    (await dev.api(`/studio/v1/runs/${id}`)).status;
  /** Answers yes; the answer comes back once the run has gone on to its end. */
  const approve = async (id: string) => {
    const [question] = (await dev.api(`/studio/v1/interrupts?runId=${id}`)).interrupts;
    await dev.api(`/studio/v1/interrupts/${question.id}/resolve`, { decision: "approve" });
  };

  beforeAll(async () => {
    ws = await workspace(`review-queues-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    const start = async (input: string) =>
      (await dev.api<{ id: string }>("/studio/v1/runs", { entry: "review-gate", input })).id;
    done = await start("The parcel left the depot");
    waits = await start("Refund R-2002");
    await approve(done);
    expect(await statusOf(done)).toBe("succeeded");
    expect(await statusOf(waits)).toBe("waiting");
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(hash: string, width = 1440) {
    const watched = await watchedContext(browser, { viewport: { width, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((to) => {
      window.location.hash = to;
    }, hash);
    return { page, watched, close: () => watched.context.close() };
  }
  const picture = (page: Awaited<ReturnType<typeof open>>["page"], name: string) =>
    engine === "webkit"
      ? undefined
      : page.screenshot({ path: path.join(artifactsDir(), `review-queues-${name}-${engine}.png`) });

  it("takes the ended run from the Runs page, and starts the review there", async () => {
    const { page, watched, close } = await open("#/runs");
    for (const id of [done, waits])
      await page
        .locator("li.runs-item", { has: page.locator(`[data-run-id="${id}"]`) })
        .getByTestId("runs-select")
        .check();
    expect(await page.getByTestId("aq-left-out").innerText()).toBe(
      "1 run has not ended, so it has no answer to review yet. It is left out.",
    );
    expect(await page.getByTestId("aq-add").innerText()).toBe("Add 1 run to queue");
    await page.getByTestId("aq-new-name").fill("Refunds, week 52");
    await page.getByTestId("aq-add").click();
    await page.getByText("A queue name is 1 to 128 letters").waitFor();
    await page.getByTestId("aq-new-name").fill("Refunds week 52");
    await picture(page, "left-out");
    await page.getByTestId("aq-add").click();
    await page.getByTestId("runs-notice-review").click();
    const reviewer = page.getByTestId("reviewer");
    await reviewer.getByTestId("reviewer-run").waitFor();
    expect(await reviewer.getByTestId("reviewer-counts").innerText()).toBe(
      "0 of 1 reviewed, 1 waiting",
    );
    await reviewer.getByTestId("reviewer-note").fill("Half a note");
    await reviewer.getByTestId("reviewer-open-run").click();
    const record = page.locator("aside.drawer, .drawer").filter({ hasText: "Run record" });
    await record.waitFor();
    await page.getByText("Chain verified").waitFor();
    // The record has the keyboard, stands over the review, and Esc closes it alone.
    expect(
      await record.evaluate((node) => {
        const box = node.getBoundingClientRect();
        const top = document.elementFromPoint(box.left + box.width / 2, box.top + 20);
        return [node.contains(document.activeElement), node.contains(top)];
      }),
    ).toEqual([true, true]);
    await picture(page, "record");
    await page.keyboard.press("Escape");
    await record.waitFor({ state: "detached" });
    expect(await reviewer.getByTestId("reviewer-note").inputValue()).toBe("Half a note");
    await reviewer.getByTestId("reviewer-up").click();
    await reviewer.getByTestId("reviewer-done").click();
    await expect
      .poll(() => reviewer.getByTestId("reviewer-counts").innerText())
      .toBe("1 of 1 reviewed, 0 waiting");
    await expect
      .poll(() => reviewer.getByTestId("reviewer-reviewed-by").innerText())
      .toMatch(/^By you · /);
    expect(watched.errors).toEqual([]);
    await close();
  }, 90_000);

  it("shows no question as an answer: a run that waits is not rated until it has ended", async () => {
    const queue = (await dev.api("/studio/v1/annotation-queues", { name: "By a program" })).queue;
    await dev.api(`/studio/v1/annotation-queues/${queue.id}/items`, { runIds: [waits] });
    const { page, close } = await open("#/", 390);
    await page.getByTestId("header-menu").click();
    await page.getByTestId("review-open").click();
    await page
      .getByTestId("queues-row")
      .filter({ hasText: "By a program" })
      .getByTestId("queue-review")
      .click();
    const reviewer = page.getByTestId("reviewer");
    await reviewer.getByTestId("reviewer-claim").click();
    expect(await reviewer.getByTestId("reviewer-no-answer").innerText()).toBe(
      "No answer yet: it waits for an approval or an answer. There is nothing to rate; skip it, or look again when it has ended.",
    );
    expect(await reviewer.getByTestId("reviewer-done").count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await picture(page, "no-answer-390");
    await approve(waits);
    await expect.poll(() => statusOf(waits)).toBe("succeeded");
    await reviewer.getByTestId("reviewer-look-again").click();
    await reviewer.getByTestId("reviewer-done").waitFor();
    expect(await reviewer.getByTestId("reviewer-output").innerText()).toContain("Refund R-2002");
    await close();
  }, 90_000);

  it("shows and takes away a rating under the answer as it is given and removed", async () => {
    const { page, close } = await open(`#/e/review-gate?run=${waits}`);
    await page.getByTestId("turn-menu").last().click();
    await page.getByTestId("turn-action-record").click();
    await page.getByTestId("run-feedback-open").click();
    await page.getByTestId("run-feedback-down").click();
    const card = page.locator(".review-summary");
    await expect.poll(() => card.innerText()).toContain("Thumbs down");
    expect(await card.innerText()).not.toContain("Thumbs:");
    await page.getByTestId("run-feedback-remove").click();
    await expect.poll(() => card.count()).toBe(0);
    await close();
  }, 60_000);
});
