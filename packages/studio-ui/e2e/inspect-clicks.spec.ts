// Inspect saved checkpoints and node timing through the entry list, run controls and menus.
// The built dev server uses the fixture's deterministic models; API reads only cross-check what the page shows.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { startRun, STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type WatchedContext } from "./harness.js";

type Checkpoint = StudioRunView["checkpoints"][number];
const runIdOf = (page: Page): string => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const comparison = (page: Page) => page.getByRole("dialog", { name: "Compare saved points", exact: true });
const cardSelector = (nodeId: string): string => `[data-testid="studio-node"][data-node-id="${nodeId}"]`;
// A compare row's key is a path ("nodes.route"): read it through the state object one segment at a time.
const stateValue = (checkpoint: Checkpoint, key: string): unknown => key.split(".").reduce<unknown>((value, part) =>
  value !== null && typeof value === "object" && Object.hasOwn(value, part) ? (value as Record<string, unknown>)[part] : undefined, checkpoint.state);
const shownValue = (value: unknown): string => value === undefined ? "Not present" : JSON.stringify(value, null, 2)!;

function elapsedWords(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const seconds = Math.round(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`;
}

function expectClean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

describe("Checkpoint comparison and node timing in Chromium (built dev server; deterministic models)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("inspect-clicks-chromium");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function withPage(action: (page: Page) => Promise<void>, width = 1440): Promise<void> {
    const watched = await watchedContext(browser, { viewport: { width, height: 1000 } });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.locator(S.entriesHome).waitFor();
      await action(page);
      expectClean(watched);
    } finally {
      await watched.context.close();
    }
  }

  async function savedRun(page: Page): Promise<StudioRunView> {
    const runId = runIdOf(page);
    expect(runId, "the page selected the run that was submitted").not.toBe("");
    const view = await page.evaluate(async ({ id, token }) => {
      const response = await fetch(`/studio/v1/runs/${encodeURIComponent(id)}`, {
        headers: { authorization: `Bearer ${token}` }
      });
      if (!response.ok) throw new Error(`Reading the saved run returned ${response.status}`);
      return await response.json() as StudioRunView;
    }, { id: runId, token: dev.token });
    expect(view.id).toBe(runId);
    expect(view.status).toBe("succeeded");
    expect(view.threadId, "the run belongs to a conversation").toBeTruthy();
    expect(new URL(page.url()).hash.split("?")[0]).toBe(`#/t/${encodeURIComponent(view.threadId ?? "")}`);
    return view;
  }

  async function finishedRouter(page: Page): Promise<StudioRunView> {
    await page.locator(S.entryRow("router")).click();
    await page.locator('[data-testid="composer-message"]').fill("Which path answers this question?");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="turn"][data-status="succeeded"]').waitFor({ timeout: 30_000 });
    const view = await savedRun(page);
    expect(view.entryId).toBe("router");
    await page.locator(`[data-testid="turn"][data-run-id="${view.id}"][data-status="succeeded"]`).waitFor();
    return view;
  }

  async function endpoints(page: Page, view: StudioRunView): Promise<{ first: Checkpoint; latest: Checkpoint }> {
    expect(view.checkpoints.length, "saved endpoints to compare").toBeGreaterThanOrEqual(2);
    const first = view.checkpoints[0]!;
    const latest = view.checkpoints.at(-1)!;
    const dialog = comparison(page);
    await dialog.waitFor();
    const from = dialog.getByTestId("compare-from-checkpoint");
    const to = dialog.getByTestId("compare-to-checkpoint");
    await expect.poll(() => from.locator("option").count()).toBe(view.checkpoints.length);
    await expect.poll(() => to.locator("option").count()).toBe(view.checkpoints.length);
    await from.selectOption(first.id);
    await to.selectOption(first.id);
    await expect.poll(() => dialog.getByTestId("checkpoint-compare-row").count()).toBe(0);
    expect(await dialog.getByText("No fields changed.", { exact: true }).isVisible()).toBe(true);
    await to.selectOption(latest.id);
    await expect.poll(() => from.inputValue()).toBe(first.id);
    await expect.poll(() => to.inputValue()).toBe(latest.id);
    return { first, latest };
  }

  async function expectChange(page: Page, key: string, from: Checkpoint, to: Checkpoint): Promise<void> {
    // The comparison reads in words; the field diff (paths, values) opens under Show raw changes (closed again on a new pair).
    const toggle = comparison(page).getByTestId("checkpoint-compare-raw-toggle");
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    const row = comparison(page).getByTestId("checkpoint-compare-row").filter({
      has: page.getByRole("group", { name: `Before ${key}`, exact: true })
    });
    await expect.poll(() => row.count()).toBe(1);
    const before = stateValue(from, key);
    const after = stateValue(to, key);
    expect(before, `saved state differs at ${key}`).not.toEqual(after);
    const kind = before === undefined ? "Added" : after === undefined ? "Removed" : "Changed";
    expect(await row.locator("p").first().innerText()).toBe(`${key} · ${kind}`);
    await expect.poll(() => row.getByRole("group", { name: `Before ${key}`, exact: true }).getByTestId("checkpoint-compare-before").textContent())
      .toBe(shownValue(before));
    await expect.poll(() => row.getByRole("group", { name: `After ${key}`, exact: true }).getByTestId("checkpoint-compare-after").textContent())
      .toBe(shownValue(after));
  }

  it("the turn menu compares the first and latest saved checkpoints, swaps direction and closes back to the turn", async () => {
    await withPage(async (page) => {
      const view = await finishedRouter(page);
      const turn = page.locator(`[data-testid="turn"][data-run-id="${view.id}"]`);
      const route = new URL(page.url()).hash;
      await turn.hover();
      await turn.locator(S.turnMenu).click();
      const item = page.locator(S.turnAction("compare-checkpoints"));
      expect(await item.innerText()).toBe("Compare saved points");
      await item.click();
      const { first, latest } = await endpoints(page, view);
      await comparison(page).getByTestId("checkpoint-compare-raw-toggle").click();
      const rows = comparison(page).getByTestId("checkpoint-compare-row");
      await expect.poll(() => rows.count()).toBeGreaterThan(0);
      const key = await rows.first().locator("code").innerText();
      expect([...Object.keys(first.state), ...Object.keys(latest.state)].some((top) => key === top || key.startsWith(`${top}.`))).toBe(true);
      await expectChange(page, key, first, latest);
      await comparison(page).getByRole("button", { name: "Swap saved points", exact: true }).click();
      await expect.poll(() => comparison(page).getByTestId("compare-from-checkpoint").inputValue()).toBe(latest.id);
      await expect.poll(() => comparison(page).getByTestId("compare-to-checkpoint").inputValue()).toBe(first.id);
      await expectChange(page, key, latest, first);
      await comparison(page).getByRole("button", { name: "Close", exact: true }).click();
      await comparison(page).waitFor({ state: "detached" });
      expect(new URL(page.url()).hash).toBe(route);
      expect(await turn.isVisible()).toBe(true);
      await turn.hover();
      await turn.locator(S.turnMenu).click();
      await page.locator(S.turnAction("compare-checkpoints")).waitFor();
      await page.keyboard.press("Escape");
    });
  }, 90_000);

  it("the tree run menu offers comparison; with fewer than two saved checkpoints the drawer asks for another run", async () => {
    await withPage(async (page) => {
      await page.locator(S.entryRow("tree")).click();
      await page.locator('[data-testid="tree-canvas"]').waitFor();
      await startRun(page, { version: "2.4.0" });
      await page.locator(`${S.runStatus}[data-status="succeeded"]`).waitFor({ timeout: 60_000 });
      const view = await savedRun(page);
      expect(view.entryId).toBe("tree");
      const route = new URL(page.url()).hash;
      await page.locator(S.runMenu).click();
      await expect.poll(() => page.locator(S.runMenu).getAttribute("aria-expanded")).toBe("true");
      const item = page.getByRole("menuitem", { name: "Compare saved points", exact: true });
      await item.click();
      if (view.checkpoints.length < 2) {
        await comparison(page).getByTestId("compare-one-checkpoint").waitFor();
        console.info(`Tree comparison with ${view.checkpoints.length} saved checkpoints: the drawer asks for another run.`);
      } else {
        await endpoints(page, view);
        console.info(`Tree comparison opened through the run menu: ${view.checkpoints.length} saved checkpoints.`);
      }
      await comparison(page).getByRole("button", { name: "Close", exact: true }).click();
      await comparison(page).waitFor({ state: "detached" });
      expect(new URL(page.url()).hash).toBe(route);
      expect(await page.locator('[data-testid="tree-canvas"]').isVisible()).toBe(true);
    });
  }, 120_000);

  it("the raw comparison shows zero changed rows for one saved point and exact paths for a different pair", async () => {
    await withPage(async (page) => {
      const view = await finishedRouter(page);
      await turnAction(page, "compare-checkpoints");
      const dialog = comparison(page);
      const from = dialog.getByTestId("compare-from-checkpoint");
      const to = dialog.getByTestId("compare-to-checkpoint");
      const first = view.checkpoints[0]!;
      const latest = view.checkpoints.at(-1)!;
      await from.selectOption(first.id);
      await to.selectOption(first.id);
      const raw = dialog.getByTestId("checkpoint-compare-raw-toggle");
      const rows = dialog.getByTestId("checkpoint-compare-row");
      const paths = rows.locator(".field-diff-path code");
      await raw.click();
      await expect.poll(() => raw.getAttribute("aria-expanded")).toBe("true");
      await dialog.locator(".field-diff").waitFor();
      expect(await rows.count()).toBe(0);

      await to.selectOption(latest.id);
      await expect.poll(() => dialog.getByTestId("checkpoint-compare-to").getAttribute("data-checkpoint")).toBe(latest.id);
      await raw.click();
      const changedPaths = (before: unknown, after: unknown, prefix = ""): string[] => {
        if (JSON.stringify(before) === JSON.stringify(after)) return [];
        if (before === null || after === null || typeof before !== "object" || typeof after !== "object" || Array.isArray(before) !== Array.isArray(after)) return [prefix];
        const left = before as Record<string, unknown>, right = after as Record<string, unknown>;
        return [...new Set([...Object.keys(left), ...Object.keys(right)])].flatMap((key) =>
          changedPaths(left[key], right[key], Array.isArray(before) ? `${prefix}[${key}]` : prefix === "" ? key : `${prefix}.${key}`));
      };
      const expected = changedPaths(first.state, latest.state).sort();
      expect(expected.length).toBeGreaterThan(0);
      expect(await rows.count()).toBe(expected.length);
      expect((await paths.allTextContents()).sort()).toEqual(expected);
    });
  }, 90_000);

  it("Escape collapses the tree run menu and removes its comparison action", async () => {
    await withPage(async (page) => {
      await page.locator(S.entryRow("tree")).click();
      await page.locator('[data-testid="tree-canvas"]').waitFor();
      await startRun(page, { version: "2.4.0" });
      await page.locator(`${S.runStatus}[data-status="succeeded"]`).waitFor({ timeout: 60_000 });
      const menu = page.locator(S.runMenu);
      await menu.click();
      const item = page.getByRole("menuitem", { name: "Compare saved points", exact: true });
      await item.waitFor();
      expect(await menu.getAttribute("aria-expanded")).toBe("true");
      await page.keyboard.press("Escape");
      await expect.poll(() => menu.getAttribute("aria-expanded")).toBe("false");
      expect(await item.count()).toBe(0);
    });
  }, 120_000);

  async function expectHoverAndFocusTiming(page: Page, nodeId: string, timing: string): Promise<void> {
    const card = page.locator(cardSelector(nodeId));
    await card.hover();
    await expect.poll(() => card.getAttribute("title")).toBe(timing);
    const wrapper = page.locator(S.flowNode).filter({ has: card });
    expect(await wrapper.count()).toBe(1);
    const focused = page.locator(`${S.flowNode}:focus`).filter({ has: card });
    // Traverse the actual Tab order instead of setting DOM focus or selecting a graph step.
    for (let stop = 0; stop < 100; stop += 1) {
      await page.keyboard.press("Tab");
      if (await focused.count() === 1) break;
    }
    expect(await focused.count(), `${nodeId} is reachable by Tab`).toBe(1);
    await expect.poll(() => focused.getAttribute("aria-description")).toBe(timing);
    expect(await card.getAttribute("title")).toBe(timing);
  }

  it("node hover and keyboard focus report saved execution count and elapsed time, including the branch that did not run", async () => {
    await withPage(async (page) => {
      const view = await finishedRouter(page);
      const executed = view.steps.filter((step) => step.nodeId === "route" && step.status !== "skipped");
      expect(executed).toHaveLength(1);
      expect(executed[0]!.status).toBe("succeeded");
      const elapsed = executed.map((step) => Date.parse(step.endedAt) - Date.parse(step.startedAt));
      for (const ms of elapsed) {
        expect(Number.isFinite(ms)).toBe(true);
        expect(ms).toBeGreaterThanOrEqual(0);
      }
      const timing = `1 run · ${elapsedWords(elapsed.reduce((sum, ms) => sum + ms, 0))} elapsed`;
      expect(view.steps.filter((step) => step.nodeId === "slow" && step.status !== "skipped")).toHaveLength(0);
      await page.getByTestId("map-open").click();
      await page.locator(S.canvas).waitFor();
      await expectHoverAndFocusTiming(page, "route", timing);
      await expectHoverAndFocusTiming(page, "slow", "Not run · 0 runs");
      expect(runIdOf(page)).toBe(view.id);
    }, 1200);
  }, 90_000);
});
