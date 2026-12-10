// Start from a sample (STUDIO-10X §6.2 "Empty project", §6.2.1), end to end, in Chromium, Firefox and WebKit
// (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` in an empty folder OUTSIDE this repository (no
// node_modules above it): the only way the created sample's modules find @omega/core is the link the create writes.
//
//   - the empty project shows Start from a sample first: Support desk and its four agents; "Using another framework?"
//     lists what Studio can't do yet, one click away
//   - Use this sample asks before anything is written ("Create ./studio-samples/support-desk here?"), focus on Create;
//     Cancel writes nothing and gives focus back; Create writes the folder and omega.studio.json, and nothing else
//   - omega dev loads them by itself: Home shows Support, Research team and Order router, all ready
//   - the Order router runs its real code from the created folder (no model): the sync fails once with the sample's own
//     sentence, on its failure card
//   - asked again, omega dev refuses (409) and writes nothing; within the density budget at 1440, 1024 and 390

import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, startRun, waitForRunStatus } from "../src/testing/page-objects.js";
import { AT_REST_BUDGET, density } from "./density.js";
import { e2eEngines, killAllDevServers, launchEngine, REPO, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { emptyWorkspace, evidenceDir, type L5Workspace } from "./l5-support.js";

const focusOf = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null);

describe.each(e2eEngines())("Start from a sample in %s (built omega dev; an empty folder outside the repo; no model)", (engine: EngineName) => {
  let browser: Browser;
  let ws: L5Workspace;
  let dev: DevServer;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await emptyWorkspace(`start-sample-${engine}`);
    expect(path.relative(REPO, ws.project).startsWith(".."), "the empty folder is outside the repository").toBe(true);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("asks before it writes, writes the sample and omega.studio.json only, and omega dev loads its four agents; the Order router runs", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"][data-state="empty"]');
    const card = page.locator('[data-testid="start-sample"]');
    await card.waitFor();
    // First of the three cards: the sample by name, its agents, one quiet button.
    expect(await page.locator(".start-cards > section").first().getAttribute("data-testid")).toBe("start-sample");
    expect(await card.locator('[data-testid="start-sample-agents"] li').allTextContents())
      .toEqual(["Support · Workflow", "Research team · Team", "Order router · Workflow", "Draft and review · Workflow"]);
    expect(await page.locator('button[data-variant="primary"]').count(), "no filled button before the question").toBe(0);
    // Using another framework? lists what Studio can't do yet, one click away.
    await page.locator('[data-testid="not-yet"] summary').click();
    expect(await page.locator('[data-testid="not-yet"] li').first().textContent()).toContain("Opening a LangGraph config with dotted module selectors");
    for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size);
      const found = await density(page);
      expect(found.count, `empty Home at ${size.width}: ${found.counted.join(", ")}`).toBeLessThanOrEqual(AT_REST_BUDGET);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `no sideways scroll at ${size.width}`).toBeLessThanOrEqual(size.width);
      await page.screenshot({ path: path.join(evidenceDir(), `start-sample-${engine}-empty-${size.width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // The question, said whole, with focus on Create; Cancel writes nothing and gives focus back.
    await card.locator('[data-testid="start-sample-use"]').click();
    await expect.poll(() => focusOf(page)).toBe("start-sample-create");
    expect((await card.locator('[data-testid="start-sample-ask"]').innerText()).replace(/\s+/g, " "))
      .toContain(`Create ./studio-samples/support-desk here? Studio copies the sample into it and writes omega.studio.json, listing its 4 agents. Nothing else in ${path.basename(ws.project)} changes.`);
    await page.screenshot({ path: path.join(evidenceDir(), `start-sample-${engine}-ask.png`) });
    // Safari moves Tab between fields only; Option+Tab reaches every control (the platform's setting, not ours).
    await page.keyboard.press(engine === "webkit" ? "Alt+Tab" : "Tab");
    expect(await focusOf(page)).toBe("start-sample-cancel");
    await page.keyboard.press("Enter");
    await expect.poll(() => focusOf(page)).toBe("start-sample-use");
    // (omega dev keeps its own store and key in .omega/ from the start.)
    const own = () => readdirSync(ws.project).filter((name) => name !== ".omega").sort();
    expect(own(), "Cancel wrote nothing").toEqual([]);

    // Create: the folder and omega.studio.json, and nothing else; then omega dev loads the agents by itself.
    await card.locator('[data-testid="start-sample-use"]').click();
    await expect.poll(() => focusOf(page)).toBe("start-sample-create");
    await page.keyboard.press("Enter");
    await expect.poll(own, { timeout: 10_000 }).toEqual(["omega.studio.json", "studio-samples"]);
    for (const id of ["support", "research-team", "order-router", "draft-review"]) await page.waitForSelector(`[data-testid="agent-card"][data-entry-id="${id}"]`, { timeout: 60_000 });
    const entries = (await dev.api("/studio/v1/entries")).entries as Array<{ id: string; status: string; runnable: boolean }>;
    expect(entries.map((entry) => [entry.id, entry.status, entry.runnable])).toEqual([
      ["support", "ready", true], ["research-team", "ready", true], ["order-router", "ready", true], ["draft-review", "ready", true]
    ]);
    await page.screenshot({ path: path.join(evidenceDir(), `start-sample-${engine}-loaded.png`) });

    // The Order router's real code runs from the created folder: the fast lane, then the sync fails once on purpose.
    await page.locator('[data-testid="agent-card"][data-entry-id="order-router"] [data-testid="card-run"]').click();
    await page.waitForFunction(() => window.location.hash.startsWith("#/e/order-router"));
    await page.waitForSelector('[data-testid="story"]');
    await page.screenshot({ path: path.join(evidenceDir(), `start-sample-${engine}-router.png`) });
    await startRun(page, { order_id: "A-2210", amount: 42, country: "DE" });
    await waitForRunStatus(page, "failed");
    await page.waitForSelector('[data-testid="failure-card"]');
    expect(await page.locator('[data-testid="failure-error"]').innerText()).toContain("This sample fails the first sync of each order on purpose");
    expect(existsSync(path.join(ws.project, "studio-samples", "support-desk", "entries", "order-router.ts"))).toBe(true);

    // Asked again, it refuses and writes nothing.
    const again = await fetch(`${dev.url}/studio/v1/samples`, {
      method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" }, body: JSON.stringify({ sample: "support-desk" })
    });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe("sample_not_here");
    expect(watched.elsewhere, "requests to other hosts").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
  }, 180_000);
});
