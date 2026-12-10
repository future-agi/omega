// W13's task tree view in Chromium, Firefox and WebKit against the BUILT `omega dev` on a copy of the Studio
// fixture project. The fixture's `tree` entry runs a verified task tree whose solver and certifier are scripted
// (deterministic): the certifier fails the changelog's first attempt and passes its second, a discovery prunes one
// task and revises another. Nothing else is faked: the tree runs in omega dev's worker, its events reach the run's
// durable log as `custom` frames, and the page folds them. Every non-loopback request is aborted and recorded.
//
//   1. fake-detector: the tree's card count rises across at least 3 animation frames before the run ends, and the
//      live tree on the page equals the tree step's output (TreeResult.nodes: ids, parents, statuses, verdicts).
//   2. Scrubbing to event N shows exactly an independent fold (written here) of the first N events the server
//      streams; Replay plays them back; a task's panel shows what was known at that event.
//   3. After omega dev restarts, the replayed tree equals the live one, from the same events with the same seqs.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, startRun, STUDIO_SELECTORS, waitForRunStatus } from "../src/testing/page-objects.js";
import { recordTreeGrowth, scrubberOnPage, TREE_SELECTORS as T, treeGrowth, treeOnPage, type TreeNodeOnPage } from "../src/tree/tree-page.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const INPUT = { version: "2.4.0" };
const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

/** A tree event as this test reads it from the server's SSE text (its own parsing, not the protocol's). */
interface WireTask { id: string; parentId: string | null; goal: string; status: string; attempts: number }
interface WireEvent { seq: number; tree: string; kind: string; node: WireTask | null; verdict: string | null; changes: WireTask[] }
interface Folded { id: string; parentId: string | null; status: string; verdict: string | null }

/** Every tree event the server streams for a run, read whole from `?streamMode=custom`, with each frame's SSE id. */
async function serverTreeEvents(dev: DevServer, runId: string): Promise<Array<{ id: string | undefined; event: WireEvent }>> {
  const response = await fetch(`${dev.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream?streamMode=custom`, {
    headers: { authorization: `Bearer ${dev.token}`, "last-event-id": "0" }
  });
  expect(response.status).toBe(200);
  const out: Array<{ id: string | undefined; event: WireEvent }> = [];
  for (const block of (await response.text()).split("\n\n")) {
    if (/^event: (.*)$/m.exec(block)?.[1] !== "custom") continue;
    const frame = JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as { data: { name: string; data: WireEvent } };
    if (frame.data.name === "omega.tree") out.push({ id: /^id: (.*)$/m.exec(block)?.[1], event: frame.data.data });
  }
  return out;
}

/** The tree after the first `n` events, folded independently: each task as the last event naming it left it. */
function foldFirst(events: readonly WireEvent[], n: number): Folded[] {
  const tasks = new Map<string, Folded>();
  for (const event of events.slice(0, n)) {
    for (const seen of [...event.changes, ...(event.node === null ? [] : [event.node])]) {
      tasks.set(seen.id, { id: seen.id, parentId: seen.parentId, status: seen.status, verdict: tasks.get(seen.id)?.verdict ?? null });
    }
    if (event.node !== null && event.verdict !== null) tasks.get(event.node.id)!.verdict = event.verdict;
  }
  return [...tasks.values()];
}

const shape = (nodes: ReadonlyArray<Pick<TreeNodeOnPage, "id" | "parentId" | "status" | "verdict">>): Folded[] =>
  nodes.map(({ id, parentId, status, verdict }) => ({ id, parentId, status, verdict }));
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

function expectClean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

/** axe on the settled page: a card that just appeared is still fading in, and contrast is judged once it has. */
async function axeSerious(page: Page): Promise<string[]> {
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"), undefined, { timeout: 5_000 });
  await page.evaluate(AXE);
  return page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
    const result = await axe.run(document, { resultTypes: ["violations"] });
    return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
      .map((item) => `${item.id}: ${item.nodes.map((node: { target: string[]; failureSummary?: string }) =>
        `${node.target.join(" ")} (${node.failureSummary ?? ""})`).join(" | ")}`);
  });
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  for (let attempt = 0; attempt < 3 && await page.evaluate(() => document.documentElement.dataset.theme) !== theme; attempt += 1) {
    await page.locator(STUDIO_SELECTORS.themeToggle).click();
  }
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
}

/** Waits until the page has every tree event the server streams for the run, and returns them. */
async function settled(page: Page, dev: DevServer, runId: string): Promise<WireEvent[]> {
  const events = (await serverTreeEvents(dev, runId)).map((item) => item.event);
  await page.waitForFunction((count) => document.querySelector('[data-testid="event-scrubber"]')?.getAttribute("data-count") === String(count),
    events.length, { timeout: 30_000 });
  return events;
}

async function scrubTo(page: Page, position: number): Promise<void> {
  await page.locator(T.range).fill(String(position));
  await page.waitForFunction((wanted) => document.querySelector('[data-testid="event-scrubber"]')?.getAttribute("data-position") === String(wanted),
    position, { timeout: 10_000 });
}

describe.each(e2eEngines())("Task tree view in %s (built omega dev; scripted solver and certifier (deterministic))", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let runId = "";
  let liveTree: TreeNodeOnPage[] = [];
  let liveEvents: Array<{ id: string | undefined; event: WireEvent }> = [];

  beforeAll(async () => {
    ws = await workspace(`task-tree-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("fake-detector: the tree grows across at least 3 frames during the run, and the live tree equals TreeResult.nodes", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.locator(STUDIO_SELECTORS.entryRow("tree")).click();
    await page.waitForSelector(T.view);
    await page.locator(STUDIO_SELECTORS.inputEditor).waitFor();
    expect(await page.locator(T.node).count()).toBe(0);
    await recordTreeGrowth(page);
    await startRun(page, INPUT);
    await waitForRunStatus(page, "succeeded", 60_000);
    runId = runIdOf(page);
    const growth = await treeGrowth(page);
    console.info(`[${engine}] tree card counts by frame while the run executed: ${JSON.stringify(growth)}`);
    const during = growth.filter((sample) => !ENDED.has(sample.status) && sample.count > 0);
    const counts = [...new Set(during.map((sample) => sample.count))];
    expect(counts.length, `card counts seen while the run executed: ${JSON.stringify(growth)}`).toBeGreaterThanOrEqual(3);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(new Set(during.map((sample) => sample.frame)).size).toBe(during.length);

    const events = await settled(page, dev, runId);
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    const result = run.steps.find((step: { nodeId: string }) => step.nodeId === "tree").output.content;
    expect(result).toMatchObject({ protocol: "studio-tree/1", verified: true });
    liveTree = await treeOnPage(page);
    expect(shape(liveTree)).toEqual(result.nodes.map((node: Folded) => ({ id: node.id, parentId: node.parentId, status: node.status, verdict: node.verdict })));
    expect(shape(liveTree)).toEqual(foldFirst(events, events.length));
    const byGoal = (goal: string) => liveTree.find((node) => node.goal === goal)!;
    expect(byGoal("Write the changelog")).toMatchObject({ attempts: 2, chip: "Pass", verdict: "pass" });
    expect(await page.locator(`${T.nodeId(byGoal("Write the changelog").id)} [data-testid="tree-again"]`).textContent()).toBe("×2");
    expect(byGoal("Email the mailing list")).toMatchObject({ status: "pruned", mark: "pruned", chip: "Not checked" });
    expect(byGoal("Tag and sign the release")).toMatchObject({ mark: "revised", chip: "Pass" });
    expect(byGoal("Run the test suite")).toMatchObject({ chip: "Pass" });
    expect(await calmViolations(page)).toEqual([]);
    expectClean(watched);
    // After the checks (WebKit reports the style element a screenshot adds as a CSP violation): a second run, for
    // the owner's screenshots of a tree growing and grown.
    await page.locator(STUDIO_SELECTORS.runAction).click();
    await startRun(page, INPUT);
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="tree-node"]').length >= 5, undefined, { timeout: 30_000 });
    await page.screenshot({ path: path.join(artifactsDir(), `task-tree-${engine}-running.png`), caret: "initial" });
    await waitForRunStatus(page, "succeeded", 60_000);
    await page.screenshot({ path: path.join(artifactsDir(), `task-tree-${engine}-done.png`), caret: "initial" });
    await watched.context.close();
  }, 120_000);

  it("scrubbing to event N shows an independent fold of the first N events; Replay plays them back; panels show that moment", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(`${dev.url}/#/e/tree?run=${encodeURIComponent(runId)}&t=${dev.token}`);
    await page.waitForSelector(T.view);
    const events = await settled(page, dev, runId);
    const count = events.length;
    expect(await scrubberOnPage(page)).toMatchObject({ position: count, count, meta: `Event ${count} of ${count}` });
    for (const n of [1, 3, 5, 9, 11, 12, 19, 25, count - 1]) {
      await scrubTo(page, n);
      expect(shape(await treeOnPage(page)), `event ${n}`).toEqual(foldFirst(events, n));
      expect((await scrubberOnPage(page)).meta).toBe(`Event ${n} of ${count}`);
    }
    // The keyboard moves it too: Home is the first event, ] the next.
    await page.locator(T.canvas).click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("Home");
    await page.waitForFunction(() => document.querySelector('[data-testid="event-scrubber"]')?.getAttribute("data-position") === "1");
    await page.keyboard.press("]");
    await page.waitForFunction(() => document.querySelector('[data-testid="event-scrubber"]')?.getAttribute("data-position") === "2");
    expect(shape(await treeOnPage(page))).toEqual(foldFirst(events, 2));

    // The changelog's panel just after its first check (one attempt, Fail), then at the end (Fail, then Pass).
    const changelog = events.find((event) => event.kind === "certify" && event.node?.goal === "Write the changelog")!;
    await scrubTo(page, changelog.seq);
    await page.locator(T.nodeId(changelog.node!.id)).click();
    await page.locator(T.tab("attempts")).click();
    await page.waitForSelector(T.attempt);
    expect(await page.locator(T.attempt).evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.verdict))).toEqual(["fail"]);
    await page.locator(T.tab("evidence")).click();
    expect(await page.locator(T.evidenceVerdict).textContent()).toBe("Fail");
    expect(await page.locator(T.evidenceText).textContent()).toContain("breaking change");
    await scrubTo(page, count - 1);
    await page.locator(T.tab("attempts")).click();
    expect(await page.locator(T.attempt).evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.verdict))).toEqual(["fail", "pass"]);
    expect(new URL(page.url()).hash).toContain("tab=attempts");
    expect(await calmViolations(page)).toEqual([]);
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      expect(await axeSerious(page), `axe on the task tree with its panel (${theme})`).toEqual([]);
    }

    // Replay starts at the first event and plays forward to the latest; nothing runs again.
    const runsBefore = (await dev.api("/studio/v1/runs")).runs.length;
    await page.locator(T.replay).click();
    const seen: number[] = [];
    await page.waitForFunction(() => document.querySelector('[data-testid="event-scrubber"]')?.getAttribute("data-position") === "1", undefined,
      { timeout: 10_000 }).catch(() => undefined);
    for (let reads = 0; reads < 400; reads += 1) {
      const { position } = await scrubberOnPage(page);
      if (seen.at(-1) !== position) seen.push(position);
      if (position === count && seen.length > 3 && (await page.locator(T.replay).textContent()) === "Replay") break;
      await page.waitForTimeout(20);
    }
    expect(seen.length, `positions seen during Replay: ${seen.join(",")}`).toBeGreaterThan(3);
    expect(seen.slice(1)).toEqual([...seen.slice(1)].sort((a, b) => a - b));
    expect(seen.at(-1)).toBe(count);
    expect(shape(await treeOnPage(page))).toEqual(foldFirst(events, count));
    expect((await dev.api("/studio/v1/runs")).runs.length).toBe(runsBefore);
    expectClean(watched);
    await page.locator(T.nodeId(changelog.node!.id)).scrollIntoViewIfNeeded();
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      await page.screenshot({ path: path.join(artifactsDir(), `task-tree-${engine}-panel-${theme}.png`), caret: "initial" });
    }
    await watched.context.close();
  }, 120_000);

  it("after omega dev restarts, the replayed tree equals the live one, from the same events and seqs", async () => {
    liveEvents = await serverTreeEvents(dev, runId);
    dev.child.kill("SIGTERM");
    await dev.exited;
    dev = await startDev(ws.project, ws.env);
    const replayed = await serverTreeEvents(dev, runId);
    expect(replayed).toEqual(liveEvents);
    expect(replayed.map((item) => item.event.seq)).toEqual(replayed.map((_, index) => index + 1));
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(`${dev.url}/#/e/tree?run=${encodeURIComponent(runId)}&t=${dev.token}`);
    await page.waitForSelector(T.view);
    await settled(page, dev, runId);
    expect(await treeOnPage(page)).toEqual(liveTree);
    expectClean(watched);
    await watched.context.close();
  }, 120_000);
});
