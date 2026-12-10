// The round-8 comparison drawer in a real browser, against a keyless local project: the default pair it opens on,
// one side that cannot load while the browser is offline, and the notice Same chat only gives for the pick it clears.
import { rm } from "node:fs/promises";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol/client";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { routeHash } from "../src/router/routes.js";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const viewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
const drawerName = "Compare checkpoints across runs";
const latest = (run: StudioRunView) => run.checkpoints.at(-1)!.id;

let ws: Awaited<ReturnType<typeof workspace>>;
let dev: DevServer;
let browser: Browser;
// Two runs on one chat, and a single run on another chat.
let pairThread: string, soloThread: string;
let first: StudioRunView, second: StudioRunView, solo: StudioRunView;

beforeAll(async () => {
  ws = await workspace("compare-drawer-r8");
  dev = await startDev(ws.project, ws.env);
  const client = new StudioClient({ baseUrl: dev.url, token: dev.token });
  pairThread = (await client.createThread({ entryId: "router" })).id;
  first = await client.runOnThread(pairThread, { input: { question: "Compare the first route" } });
  second = await client.runOnThread(pairThread, { input: { question: "Compare the second route" } });
  soloThread = (await client.createThread({ entryId: "router" })).id;
  solo = await client.runOnThread(soloThread, { input: { question: "A chat with one run" } });
  for (const run of [first, second, solo]) {
    expect(run.status).toBe("succeeded");
    expect(run.checkpoints.length).toBeGreaterThan(1);
  }
  browser = await launchEngine("chromium", ws.env);
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (dev !== undefined) { dev.child.kill("SIGKILL"); await dev.exited; }
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

/** Opens a chat on its latest run and Compare checkpoints across runs from that turn's ⋯ menu. */
async function openCompare(page: Page, threadId: string, runId: string) {
  await page.goto(`${dev.link}&${routeHash({ kind: "thread", threadId, runId, xray: 0 }).slice(1)}`);
  // The ⋯ menu offers Compare checkpoints across runs once the turn's run has loaded; a menu opened before that is closed and opened again.
  const item = page.getByRole("menuitem", { name: "Compare checkpoints across runs", exact: true });
  for (let attempt = 0; ; attempt++) {
    await page.locator(S.turnMenu).last().click({ timeout: 20_000 });
    if (await item.waitFor({ timeout: 3_000 }).then(() => true, () => false)) break;
    if (attempt >= 8) throw new Error("the latest turn's ⋯ menu never offered Compare checkpoints across runs");
    await page.keyboard.press("Escape");
  }
  await item.click();
  const drawer = page.getByRole("dialog", { name: drawerName, exact: true });
  await drawer.waitFor();
  const picker = (side: "left" | "right", item: "run" | "checkpoint") => drawer.getByTestId(`compare-${side}-${item}`);
  const comparison = drawer.getByRole("region", { name: "Comparison", exact: true });
  const rows = comparison.getByTestId("checkpoint-compare-row");
  return { drawer, picker, comparison, rows };
}

describe.each(viewports)("round-8 comparison drawer in Chromium at $width × $height", (viewport) => {
  it("opens on this run against the chat's previous run, and says when the chat has no earlier run", async () => {
    const { context, errors, elsewhere, violations } = await watchedContext(browser, { viewport });
    try {
      const paired = await openCompare(await context.newPage(), pairThread, second.id);
      await paired.drawer.getByTestId("compare-left-writer").waitFor({ timeout: 20_000 });
      await paired.drawer.getByTestId("compare-right-writer").waitFor({ timeout: 20_000 });
      await expect.poll(async () => [await paired.picker("left", "run").inputValue(), await paired.picker("left", "checkpoint").inputValue(),
        await paired.picker("right", "run").inputValue(), await paired.picker("right", "checkpoint").inputValue()], { timeout: 15_000 })
        .toEqual([second.id, latest(second), first.id, latest(first)]);
      await paired.comparison.locator('[data-testid="checkpoint-compare-row"][data-kind="changed"]').first().waitFor();
      expect(await paired.comparison.getByTestId("compare-same").count()).toBe(0);
      expect(await paired.comparison.getByTestId("compare-right-none").count()).toBe(0);

      const alone = await openCompare(await context.newPage(), soloThread, solo.id);
      const none = alone.comparison.getByTestId("compare-right-none");
      await none.waitFor({ timeout: 20_000 });
      expect(await none.innerText()).toBe("No earlier run on this chat to compare with. Choose a run for the right side.");
      expect(await none.getAttribute("role")).toBe("status");
      await alone.drawer.getByTestId("compare-left-writer").waitFor({ timeout: 20_000 });
      expect(await alone.picker("left", "run").inputValue()).toBe(solo.id);
      await expect.poll(() => alone.picker("left", "checkpoint").inputValue()).toBe(latest(solo));
      expect(await alone.picker("right", "run").inputValue()).toBe("");
      expect(await alone.picker("right", "checkpoint").isDisabled()).toBe(true);
      expect(await alone.drawer.getByTestId("compare-right-writer").count()).toBe(0);
      expect(await alone.rows.count()).toBe(0);
      expect(errors).toEqual([]);
      expect(elsewhere).toEqual([]);
      expect(violations).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);

  // Once both sides hold a checkpoint the drawer writes the pair into the page link (`cmp=`) and the page re-renders the
  // drawer with it: the identical pair still reads as picked here, not as a linked pair.
  it("says a picked identical pair is the same checkpoint and shows no channel table", async () => {
    const { context, errors, elsewhere, violations } = await watchedContext(browser, { viewport });
    try {
      const alone = await openCompare(await context.newPage(), soloThread, solo.id);
      {
        await alone.comparison.getByTestId("compare-right-none").waitFor({ timeout: 20_000 });
        await alone.drawer.getByTestId("compare-left-writer").waitFor({ timeout: 20_000 });
        await alone.picker("right", "run").selectOption(solo.id);
        await expect.poll(() => alone.picker("right", "checkpoint").inputValue(), { timeout: 15_000 }).toBe(latest(solo));
        await alone.drawer.getByTestId("compare-right-writer").waitFor({ timeout: 20_000 });
        expect(await alone.picker("left", "checkpoint").inputValue()).toBe(latest(solo));
        expect(errors).toEqual([]);
        expect(elsewhere).toEqual([]);
        expect(violations).toEqual([]);
      }
      const same = alone.comparison.getByTestId("compare-same");
      await same.waitFor({ timeout: 10_000 });
      expect(await same.innerText()).toBe("These are the same checkpoint.");
      expect(await same.getAttribute("role")).toBe("status");
      expect(await alone.rows.count()).toBe(0);
      expect(await alone.comparison.getByTestId("compare-newer").count()).toBe(0);
      expect(await alone.comparison.getByTestId("compare-right-none").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("keeps the left side while a right run picked offline waits, then loads it on reconnect", async () => {
    const { context, errors, elsewhere, violations } = await watchedContext(browser, { viewport });
    try {
      const page = await context.newPage();
      const { drawer, picker, comparison, rows } = await openCompare(page, pairThread, second.id);
      const leftWriter = drawer.getByTestId("compare-left-writer");
      await leftWriter.waitFor({ timeout: 20_000 });
      await drawer.getByTestId("compare-right-writer").waitFor({ timeout: 20_000 });
      await expect.poll(() => picker("right", "checkpoint").inputValue(), { timeout: 15_000 }).toBe(latest(first));
      await picker("right", "run").locator(`option[value="${solo.id}"]`).waitFor({ state: "attached" });
      const leftWords = await leftWriter.innerText();
      const leftCheckpoint = await picker("left", "checkpoint").inputValue();

      await context.setOffline(true);
      await page.getByText("Connection lost. Reconnecting…", { exact: true }).waitFor({ timeout: 10_000 });
      await picker("right", "run").selectOption(solo.id);
      const offline = comparison.getByTestId("compare-right-offline");
      await offline.waitFor({ timeout: 15_000 });
      const notice = offline.getByRole("status");
      expect(await notice.innerText()).toBe("Right: Can't load while offline. It loads when the connection is back.");
      const retry = drawer.getByRole("button", { name: "Retry", exact: true });
      expect(await retry.count()).toBe(1);
      expect(await retry.isVisible()).toBe(true);
      expect(await offline.locator("button", { hasText: "Retry" }).count()).toBe(1);
      expect(await picker("right", "run").inputValue()).toBe(solo.id);
      expect(await leftWriter.innerText()).toBe(leftWords);
      expect(await picker("left", "run").inputValue()).toBe(second.id);
      expect(await picker("left", "checkpoint").inputValue()).toBe(leftCheckpoint);
      expect(await comparison.getByTestId("compare-left-offline").count()).toBe(0);
      // The left values stay on screen on their own while the right side waits.
      expect(await comparison.getByTestId("compare-side-row").count()).toBeGreaterThan(0);
      expect(await comparison.getByRole("group", { name: /^Left / }).count()).toBeGreaterThan(0);
      expect(await rows.count()).toBe(0);

      await context.setOffline(false);
      const rightWriter = drawer.getByTestId("compare-right-writer");
      await rightWriter.waitFor({ timeout: 30_000 });
      await offline.waitFor({ state: "hidden" });
      await expect.poll(() => picker("right", "checkpoint").inputValue(), { timeout: 15_000 }).toBe(latest(solo));
      expect(await picker("right", "run").inputValue()).toBe(solo.id);
      expect(await picker("left", "checkpoint").inputValue()).toBe(leftCheckpoint);
      await rows.first().waitFor();
      expect(await comparison.getByTestId("compare-side-row").count()).toBe(0);
      expect(await retry.count()).toBe(0);
      expect(errors).toEqual([]);
      expect(elsewhere).toEqual([]);
      expect(violations).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);

  it("clears a right run from another chat under Same chat only and says so", async () => {
    const { context, errors, elsewhere, violations } = await watchedContext(browser, { viewport });
    try {
      const page = await context.newPage();
      const { drawer, picker, comparison } = await openCompare(page, pairThread, second.id);
      await drawer.getByTestId("compare-left-writer").waitFor({ timeout: 20_000 });
      await drawer.getByTestId("compare-right-writer").waitFor({ timeout: 20_000 });
      const rightRun = picker("right", "run");
      await rightRun.locator(`option[value="${solo.id}"]`).waitFor({ state: "attached" });
      await rightRun.selectOption(solo.id);
      await expect.poll(() => picker("right", "checkpoint").inputValue(), { timeout: 15_000 }).toBe(latest(solo));
      await comparison.getByTestId("checkpoint-compare-row").first().waitFor({ timeout: 15_000 });
      const status = drawer.getByTestId("compare-filter-status");
      expect(await status.getAttribute("role")).toBe("status");
      expect(await status.innerText()).toBe("");

      await drawer.getByRole("checkbox", { name: "Same chat only" }).check();
      await expect.poll(() => status.innerText()).toMatch(/^Right side cleared: .+ is on another chat\.$/);
      // The notice names the cleared run in its picker words, with no raw id (the left picker still lists every run).
      const soloLabel = (await picker("left", "run").locator(`option[value="${solo.id}"]`).innerText()).trim();
      expect(soloLabel).not.toContain(solo.id);
      await expect.poll(() => status.innerText()).toBe(`Right side cleared: ${soloLabel} is on another chat.`);
      expect(await drawer.getByRole("status").filter({ hasText: "Right side cleared:" }).count()).toBe(1);
      expect(await rightRun.inputValue()).toBe("");
      expect(await rightRun.locator(`option[value="${solo.id}"]`).count()).toBe(0);
      expect(await rightRun.locator(`option[value="${first.id}"]`).count()).toBe(1);
      const cleared = comparison.getByTestId("compare-right-cleared");
      await cleared.waitFor();
      expect(await cleared.innerText()).toBe("Choose a run from the left run's chat.");
      expect(await drawer.getByTestId("compare-right-writer").count()).toBe(0);
      expect(await comparison.getByTestId("checkpoint-compare-row").count()).toBe(0);
      expect(await picker("left", "run").inputValue()).toBe(second.id);
      expect(await picker("left", "checkpoint").inputValue()).toBe(latest(second));
      expect(await drawer.getByTestId("compare-left-writer").isVisible()).toBe(true);
      expect(errors).toEqual([]);
      expect(elsewhere).toEqual([]);
      expect(violations).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);
});
