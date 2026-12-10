// A fork goes by one name on every surface that shows it, and that name carries no value its edit set (built omega dev,
// Studio fixture `nested`: input -> research -> final; keyless, deterministic, loopback only). Turn 1 is forked at its
// saved point after Research with `content` set to a long object, then continued. The crumb, the branch switcher, the
// comparison opened from "See what changed", the Runs page, the history's saved points and the conversations list all
// name it "Fork: content changed at Research".

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Page } from "playwright";
import type { Browser } from "playwright";
import type { StudioRunView, StudioThreadStateUpdateResult } from "@omega/studio-protocol/client";
import { turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const HOME_READY = '[data-testid="entries-home"][data-state="ready"]';
const NAME = "Fork: content changed at Research";
const POLICY = "Refunds are issued within 14 days of a return being received, minus shipping costs, and partial refunds apply to opened items.";

/** The fork's name as one surface reads it: from "Fork" up to the next " · " or the end of its line. */
function forkName(text: string): string | undefined {
  return /Fork\b[^·\n]*/.exec(text.replace(/[ \t]+/g, " "))?.[0].trim();
}

async function textOf(page: Page, selector: string): Promise<string> {
  const node = page.locator(selector).first();
  await node.waitFor({ timeout: 20_000 });
  return node.innerText();
}

describe("A fork's one name on every surface (Chromium, built omega dev)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("tt6-fork-one-name");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("names the continued fork identically, without the value it set, in the crumb, switcher, comparison, Runs, History and conversations list", async () => {
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "nested" });
    const first = await dev.api<StudioRunView>(`/studio/v1/threads/${thread.id}/runs`, { input: { topic: "refunds", depth: 2 } });
    expect(first.status).toBe("succeeded");
    const middle = first.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("research"));
    expect(middle, "Turn 1's saved point after Research").toBeDefined();
    const written = await dev.api<StudioThreadStateUpdateResult>(`/studio/v1/threads/${thread.id}/state`,
      { checkpointId: middle!.id, asNode: "research", values: { content: { name: "REFUND_POLICY", value: POLICY } } });
    const forkId = written.run.id;

    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(HOME_READY).waitFor();
      await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(forkId)}`);
      const fork = page.locator(`[data-testid="turn"][data-run-id="${forkId}"]`);
      await fork.waitFor({ timeout: 30_000 });
      const proceed = page.locator('[data-testid="composer-bar"][data-phase="paused"]').getByRole("button", { name: "Continue", exact: true });
      await proceed.waitFor({ timeout: 15_000 });
      await proceed.click();
      await page.locator(`[data-testid="turn"][data-run-id="${forkId}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });

      const seen: Record<string, string | undefined> = {};
      await expect.poll(async () => forkName(await textOf(page, '[data-testid="header-run"]')), { timeout: 15_000 }).toContain("Fork");
      seen.crumb = forkName(await textOf(page, '[data-testid="header-run"]'));
      seen.switcher = forkName(await textOf(page, '[data-testid="version-name"]'));

      await fork.getByTestId("state-changed-compare").first().click();
      const to = page.locator('[data-testid$="-to"]').filter({ hasText: "To:" }).first();
      await to.waitFor({ timeout: 15_000 });
      seen.compare = forkName(await to.innerText());

      if (await page.locator('[data-testid="threads-rail"][data-open="true"]').count() === 0) await page.locator("body").press("\\");
      const edited = page.locator('[data-testid="thread-run-edited"]').first();
      await edited.waitFor({ timeout: 15_000 });
      seen.conversations = (await edited.innerText()).trim();

      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.getByTestId("thread-history-checkpoint").first().waitFor();
      const forkGroup = drawer.locator('[role="group"][aria-label*="Branch 2"]').first();
      await forkGroup.waitFor({ timeout: 15_000 });
      await expect.poll(async () => (await forkGroup.getAttribute("aria-label")) ?? "", { timeout: 15_000 }).toContain("Fork");
      seen.history = forkName((await forkGroup.getAttribute("aria-label")) ?? "");
      await drawer.getByTestId("thread-history-close").click();

      await page.evaluate(() => { window.location.hash = "#/runs"; });
      const origin = page.locator(`[data-testid="runs-row"][data-run-id="${forkId}"] [data-testid="runs-row-origin"]`);
      await origin.waitFor({ timeout: 20_000 });
      // The row first reads a fallback ("Fork of run …") until the run it came from is read: wait for the full one name.
      await expect.poll(async () => forkName(await origin.innerText()), { timeout: 20_000 }).toBe(NAME);
      seen.runs = forkName(await origin.innerText());

      // One name everywhere, and it shows no value the edit set.
      expect(seen).toEqual({ crumb: NAME, switcher: NAME, compare: NAME, conversations: NAME, history: NAME, runs: NAME });
      expect(watched.errors, "page errors").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    } finally {
      await watched.context.close();
    }
  }, 240_000);
});
