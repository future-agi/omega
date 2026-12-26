// Edit state on the built page: before a save the drawer says in words whether each shared channel's value adds to what
// is there or replaces it, and approvals are not offered; after a save the value it changed is shown on the run that
// continues ("State changed: notes, now a list of 2 items"), also when that run is opened in a new tab, and the next step's input holds it.
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Locator, Page } from "playwright";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const ADDED_NOTE = "added by hand";
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");

function clean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

describe("Edit state says what a save does and shows the saved value, in Chromium", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("state-edit-shown");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function firstTurn(page: Page): Promise<string> {
    await page.goto(dev.link);
    await page.locator(HOME_READY).waitFor();
    await page.locator('[data-testid="entry-row"][data-entry-id="state-edit"]').click();
    await page.locator('[data-testid="entry-view"][data-entry-id="state-edit"]').waitFor();
    await page.getByTestId("composer-message").fill("Write the notes.");
    await page.keyboard.press("Enter");
    const turn = page.locator('[data-testid="turn"][data-turn="1"][data-status="succeeded"]');
    await turn.waitFor({ timeout: 30_000 });
    const runId = (await turn.getAttribute("data-run-id"))!;
    await expect.poll(() => runIdOf(page)).toBe(runId);
    return runId;
  }

  async function openEditState(page: Page, runId: string): Promise<Locator> {
    const turn = page.locator(`[data-testid="turn"][data-run-id="${runId}"]`);
    await turn.getByTestId("turn-menu").click();
    await turn.getByRole("menuitem", { name: "Edit state", exact: true }).click();
    const drawer = page.getByRole("dialog", { name: "Edit state", exact: true });
    await drawer.waitFor();
    await drawer.getByTestId("edit-state-node").waitFor();
    return drawer;
  }

  /** What a step of the run was given, as its step view shows it (opened from the turn's step row). */
  async function stepInput(page: Page, runId: string, nodeId: string): Promise<string> {
    const turn = page.locator(`[data-testid="turn"][data-run-id="${runId}"]`);
    if (await turn.getByTestId("steps-group").getAttribute("data-open") !== "true") await turn.getByTestId("steps-toggle").click();
    await turn.locator(`[data-testid="step-row"][data-step-node="${nodeId}"] .step-main`).first().click();
    const view = page.locator(`[data-testid="step-view"][data-node-id="${nodeId}"]`);
    await view.waitFor();
    return (await view.getByTestId("step-given").allInnerTexts()).join("\n");
  }

  const changedLines = (turn: Locator) => async () => (await turn.getByTestId("state-changed").allInnerTexts()).join("\n");

  it("says before a save that the list adds to what is there and the title replaces it", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await watched.context.newPage();
      const runId = await firstTurn(page);
      const drawer = await openEditState(page, runId);
      expect(await drawer.getByTestId("edit-state-channel-effect-notes").innerText()).toContain("Adds to the list");
      expect(await drawer.getByTestId("edit-state-channel-effect-title").innerText()).toBe("Replaces the current value. Type the text as it reads, without quotes.");
      expect(await drawer.getByTestId("edit-state-node").locator("option").allInnerTexts()).toEqual(["Draft"]);
      clean(watched);
    } finally {
      await watched.context.close();
    }
  }, 180_000);

  it("shows the merged list where the run continues, in a new tab too, and in the next step's input", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await watched.context.newPage();
      const runId = await firstTurn(page);
      const drawer = await openEditState(page, runId);
      await drawer.getByTestId("edit-state-channel-add-notes").fill(JSON.stringify([ADDED_NOTE]));
      await drawer.getByRole("button", { name: "Fork from here", exact: true }).click();
      await page.getByTestId("edit-state-result").waitFor();
      await page.getByTestId("edit-state-open-run").click();
      await expect.poll(() => runIdOf(page)).not.toBe(runId);
      const forkId = runIdOf(page)!;
      const turn = page.locator(`[data-testid="turn"][data-run-id="${forkId}"]`);
      const merged = "State changed: notes, now a list of 2 items";
      await expect.poll(changedLines(turn), { timeout: 10_000 }).toContain(merged);
      // The whole merged value is one hover away.
      expect(await turn.getByTestId("state-changed").first().getAttribute("title")).toContain(ADDED_NOTE);
      const bar = page.locator('[data-testid="composer-bar"][data-phase="paused"]');
      await bar.getByRole("button", { name: "Continue", exact: true }).click();
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      await expect.poll(changedLines(turn), { timeout: 10_000 }).toContain(merged);
      // The continued turn as the conversation shows it, before a step is opened.
      const conversation = new URL(page.url()).hash;
      expect(await stepInput(page, forkId, "final")).toContain(ADDED_NOTE);

      // Someone who opens the continued run elsewhere reads the same line: it comes from the run, not this tab.
      const other = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const second = await other.context.newPage();
        await second.goto(dev.link);
        await second.locator(HOME_READY).waitFor();
        await second.evaluate((hash) => { location.hash = hash; }, conversation);
        const again = second.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`);
        await again.waitFor({ timeout: 30_000 });
        await expect.poll(changedLines(again), { timeout: 10_000 }).toContain(merged);
        clean(other);
      } finally {
        await other.context.close();
      }
      clean(watched);
    } finally {
      await watched.context.close();
    }
  }, 240_000);
});
