// W5's page side, in Chromium, Firefox and WebKit against the BUILT `omega dev` on a copy of the Studio fixture
// project: the Events drawer behind ⋯ (its rows are the server's live mode frames, and "Parent only" hides the
// nested graphs' frames), the Run options sheet (closing the tab of a run started with "Cancel the run" cancels
// it; "Keep running" lets it finish; a delayed start shows Queued first), Run again on a failed run, and the
// drawer's messages for answers cut off inside their manifest env value (studio's e2e/cutoff-entry.ts, copied in).
// The models are function models (deterministic) and `nested` and `checkout` use fixture tools: nothing is faked
// but the model. Every non-loopback request is aborted and recorded (there must be none).

import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as same } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { nodeStatuses, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const W5 = {
  menu: '[data-testid="run-menu"]',
  menuItem: (id: string) => `[data-testid="run-menu-${id}"]`,
  drawer: '[data-testid="event-stream"]',
  mode: (mode: string) => `[data-testid="mode-${mode}"]`,
  parentOnly: '[data-testid="events-parent-only"]',
  sheet: '[data-testid="run-options-sheet"]',
  disconnect: '[data-testid="option-disconnect"]',
  after: '[data-testid="option-after"]',
  done: '[data-testid="run-options-done"]',
  runNote: '[data-testid="run-note"]',
  attempt: '[data-testid="node-attempt"]'
} as const;

const CHECKOUT_DECLINED = { customer: { name: "Ada" }, items: [{ sku: "A-1", qty: 1 }], priority: "normal", declineCard: true };
const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted", "waiting", "paused"]);

type Row = readonly [seq: number, mode: string, ns: string];

/** Manifest env values of the two cut-off entries; no other text on the page holds their first four characters. */
const CUT_VALUES = { cutoff: "QF4Y-ui-cutoff-0123456789", withdrawn: "QF4Z-ui-withdrawn-9876543210" } as const;
const CUTOFF_ENTRY = fileURLToPath(new URL("../../studio/e2e/cutoff-entry.ts", import.meta.url));

/** Adds `cutoff` (its stream breaks inside its value; the run fails) and `withdrawn` (a live router's retracted draft). */
function addCutoffEntries(project: string): void {
  copyFileSync(CUTOFF_ENTRY, path.join(project, "entries", "cutoff.ts"));
  const manifestPath = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  manifest.entries.push(
    { id: "cutoff", kind: "workflow", module: "./entries/cutoff.ts", export: "cutoff", env: { CUTOFF_SECRET: CUT_VALUES.cutoff } },
    { id: "withdrawn", kind: "workflow", module: "./entries/cutoff.ts", export: "withdrawn", env: { WITHDRAWN_SECRET: CUT_VALUES.withdrawn } });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

/** How many of a value's first characters some part of `text` holds (0: none). */
const longestStart = (text: string, value: string) => { let k = value.length; while (k > 0 && !text.includes(value.slice(0, k))) k -= 1; return k; };

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const nsLabel = (ns: readonly string[] | null) => ns === null ? "?" : ns.join(" › ");

function expectClean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

/** The mode frames the server streams for a finished run, read whole from its SSE stream: [seq, mode, namespace]. */
async function serverRows(dev: DevServer, runId: string, modes: readonly string[]): Promise<Row[]> {
  const response = await fetch(`${dev.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream?streamMode=${modes.join(",")}`, {
    headers: { authorization: `Bearer ${dev.token}`, "last-event-id": "0" }
  });
  expect(response.status).toBe(200);
  const rows: Row[] = [];
  for (const block of (await response.text()).split("\n\n")) {
    const event = /^event: (.*)$/m.exec(block)?.[1];
    const data = /^data: (.*)$/m.exec(block)?.[1];
    if (event === undefined || data === undefined || event.startsWith("studio.")) continue;
    const frame = JSON.parse(data) as { seq: number; mode: string; ns: string[] | null };
    rows.push([frame.seq, frame.mode, nsLabel(frame.ns)]);
  }
  return rows;
}

/** The rows the turn's event stream (its Raw level) shows: [seq, mode, namespace]. */
function drawerRows(page: Page): Promise<Row[]> {
  return page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="event-row"]')]
    .map((row) => [Number(row.querySelector(".events-seq")?.textContent), row.dataset.mode ?? "", row.dataset.ns ?? ""] as const));
}

/** Waits until the drawer has read the whole (ended) run and shows `count` rows. */
async function drawerSettled(page: Page, count: number): Promise<void> {
  await page.waitForFunction((wanted) => document.querySelector('[data-testid="event-stream"]')?.getAttribute("data-state") === "ended" &&
    document.querySelectorAll('[data-testid="event-row"]').length === wanted, count, { timeout: 30_000 });
}

/**
 * The turn's raw events (its ⋯ > Show raw events: the Raw level, under the turn), Run settings (the composer's footer,
 * STUDIO-10X §6.4), or one of the ⋯'s workspace items.
 */
async function openMenuItem(page: Page, id: string): Promise<void> {
  if (id === "run-options") {
    await page.locator('[data-testid="run-settings-open"]').click();
    await page.waitForSelector(W5.sheet);
    return;
  }
  const menu = page.locator('[data-testid="turn-menu"]').last();
  const item = page.locator(id === "events" ? '[data-testid="turn-level-raw"]' : `[data-testid="turn-action-${id}"]`);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await menu.getAttribute("aria-expanded") !== "true") await menu.click();
    if (await item.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) break;
  }
  await item.click();
  // The stream's modes, Parent only and format sit behind one disclosure (calm rule 14).
  if (id === "events") {
    await page.waitForSelector(W5.drawer);
    await page.locator('[data-testid="events-options"]').last().click();
    await page.locator(W5.mode("events")).waitFor({ state: "visible" });
  }
}

async function pollRun(dev: DevServer, runId: string, done: (run: any) => boolean, ms = 30_000): Promise<any> {
  const until = Date.now() + ms;
  for (;;) {
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    if (done(run)) return run;
    if (Date.now() > until) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.each(e2eEngines())("Run protocol on the page in %s (built omega dev; function models (deterministic))", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`run-protocol-${engine}`);
    addCutoffEntries(ws.project);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    // Before any await: a teardown that outlives its hook timeout keeps running, and must never reach the next engine's server.
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("⋯ > Show raw events shows the server's frames with nested namespaces; Parent only hides the child graphs' frames; two modes show exactly those two",
    async () => {
      const watched = await watchedContext(browser);
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await openEntry(page, "nested");
      await startRun(page, "go");
      await waitForRunStatus(page, "succeeded");
      const runId = runIdOf(page);
      await openMenuItem(page, "events");
      await page.waitForSelector(W5.drawer);

      // Every row is one of the server's `events` frames, in its order, under its namespace.
      const events = await serverRows(dev, runId, ["events"]);
      expect(events.map(([, , ns]) => ns)).toEqual(expect.arrayContaining(["", "research", "research › deep"]));
      await drawerSettled(page, events.length);
      expect(await drawerRows(page)).toEqual(events);

      // Parent only: the run's own graph's rows, and none of research's or deep's.
      await page.locator(W5.parentOnly).check();
      const parent = events.filter(([, , ns]) => ns === "" || ns === "?");
      expect(parent.length).toBeGreaterThan(0);
      expect(parent.length).toBeLessThan(events.length);
      await page.waitForFunction((wanted) => document.querySelectorAll('[data-testid="event-row"]').length === wanted, parent.length);
      expect(await drawerRows(page)).toEqual(parent);
      await page.locator(W5.parentOnly).uncheck();
      await drawerSettled(page, events.length);

      // events and tasks together: the drawer reads both modes, and only those two.
      await page.locator(W5.mode("tasks")).click();
      const both = await serverRows(dev, runId, ["events", "tasks"]);
      expect([...new Set(both.map(([, mode]) => mode))].sort()).toEqual(["events", "tasks"]);
      await drawerSettled(page, both.length);
      expect(await drawerRows(page)).toEqual(both);
      expectClean(watched);
      await watched.context.close();
    }, 120_000);

  it("⋯ > Show raw events, messages: an answer cut off inside its env value shows none of it; a withdrawn draft is one row saying so", async () => {
    for (const [entry, status] of [["cutoff", "failed"], ["withdrawn", "succeeded"]] as const) {
      const watched = await watchedContext(browser);
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await openEntry(page, entry);
      await startRun(page, "go");
      await waitForRunStatus(page, status);
      const runId = runIdOf(page);
      await openMenuItem(page, "events");
      await page.waitForSelector(W5.drawer);
      await page.locator(W5.mode("events")).click();
      await page.locator(W5.mode("messages")).click();
      const messages = await serverRows(dev, runId, ["messages"]);
      await drawerSettled(page, messages.length);
      expect(await drawerRows(page)).toEqual(messages);
      const details = await page.evaluate(() => [...document.querySelectorAll('[data-testid="event-row"] .events-detail')].map((cell) => cell.textContent ?? ""));
      const withdrawn = "(withdrawn: this call's earlier pieces were a draft)";
      expect(same(details, entry === "cutoff" ? ["key=", ""] : ["key=", "", withdrawn, "key=", "[redacted] end"]), `${entry}: event-row .events-detail`).toBe(true);
      const shown = `${await page.locator(W5.drawer).innerText()}\n${await page.locator("body").innerText()}`;
      expect([entry, longestStart(shown, CUT_VALUES[entry])]).toEqual([entry, 0]);
      expectClean(watched);
      await watched.context.close();
    }
  }, 120_000);

  it("Run settings 'Cancel the turn': closing the tab cancels the run; 'Keep running': the run finishes after its tab closes", async () => {
    for (const choice of ["cancel", "continue"] as const) {
      const watched = await watchedContext(browser);
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await openEntry(page, "slow-steps");
      await openMenuItem(page, "run-options");
      await page.waitForSelector(W5.sheet);
      await page.locator(W5.disconnect).selectOption(choice);
      await page.locator(W5.done).click();
      await page.waitForSelector(W5.sheet, { state: "detached" });
      if (choice === "cancel") {
        await page.waitForSelector(W5.runNote);
        expect(await page.locator(W5.runNote).textContent() === "Cancel if this page closes", `${W5.runNote}: cancel`).toBe(true);
      } else {
        await page.waitForSelector(W5.runNote, { state: "detached" });
        expect(await page.locator(W5.runNote).count()).toBe(0);
      }
      // The page follows the run on its stream: once the stream's headers arrive, the server counts this tab.
      const streamed = page.waitForResponse((response) => /\/studio\/v1\/runs\/[^/]+\/stream(\?|$)/.test(response.url()));
      await startRun(page, "go");
      await streamed;
      await page.waitForSelector('[data-node-id="step1"][data-status="running"]');
      const runId = runIdOf(page);
      const before = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect([before.status, before.policy.onDisconnect]).toEqual(["running", choice]);
      await page.close();
      const ended = await pollRun(dev, runId, (run) => ENDED.has(run.status));
      const steps = Object.fromEntries(ended.steps.map((step: { nodeId: string; status: string }) => [step.nodeId, step.status]));
      if (choice === "cancel") {
        expect(ended.status).toBe("cancelled");
        expect(steps.final).toBeUndefined();
      } else {
        expect(ended.status).toBe("succeeded");
        expect(steps).toMatchObject({ input: "succeeded", step1: "succeeded", step2: "succeeded", final: "succeeded" });
      }
      expectClean(watched);
      await watched.context.close();
    }
  }, 120_000);

  it("Run settings 'Start after 2 s': the story shows Queued for at least 2 s, with Stop in the composer, then the run finishes", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    await openEntry(page, "nested");
    await openMenuItem(page, "run-options");
    await page.locator(W5.after).fill("2");
    await page.locator(W5.done).click();
    await page.waitForSelector(W5.sheet, { state: "detached" });
    await page.waitForSelector(W5.runNote);
    expect(await page.locator(W5.runNote).textContent() === "Starts after 2 s", `${W5.runNote}: after 2 s`).toBe(true);
    const asked = Date.now();
    await startRun(page, "go");
    await waitForRunStatus(page, "queued", 10_000);
    // A queued turn is under way: while the page says Queued, the composer offers its Stop (never Send), and the run line
    // says Queued with no numbers (read in one frame, so the start 2 s later cannot race it).
    await page.waitForFunction(() => {
      if (document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") !== "queued") return false;
      const line = document.querySelector('[data-testid="run-line"][data-status="queued"]');
      return document.querySelector('[data-testid="run-action"]')?.textContent?.includes("Stop") === true &&
        document.querySelectorAll('[data-testid="run-submit"]').length === 0 && line?.textContent?.trim() === "Queued";
    }, undefined, { timeout: 10_000 });
    await waitForRunStatus(page, "succeeded");
    expect(Date.now() - asked).toBeGreaterThanOrEqual(2_000);
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(run.policy.afterSeconds).toBe(2);
    expect(Date.parse(run.startedAt) - Date.parse(run.createdAt)).toBeGreaterThanOrEqual(2_000);
    expectClean(watched);
    await watched.context.close();
  }, 120_000);

  it("⋯ > Run this turn again on a failed run makes version 2 of its turn on its thread; the failed run stays inspectable with charge's 'Attempt 2 of 2'", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    await openEntry(page, "checkout");
    await startRun(page, CHECKOUT_DECLINED);
    await waitForRunStatus(page, "failed");
    const failedId = runIdOf(page);
    await page.locator('[data-node-id="charge"][data-testid="studio-node"]').click();
    await page.waitForSelector('[data-testid="step-view"][data-node-id="charge"]');
    expect(/· attempt 2 of 2$/.test(await page.locator('[data-testid="step-view-meta"]').textContent() ?? ""), "step-view-meta: attempt 2 of 2").toBe(true);
    await page.locator('[data-testid="step-view-back"]').click();
    await page.waitForSelector('[data-testid="step-view"]', { state: "detached" });
    await page.waitForSelector('[data-testid="turn-menu"]');

    await openMenuItem(page, "run-again");
    await page.waitForFunction((old) => {
      const run = new URLSearchParams(location.hash.split("?")[1] ?? "").get("run");
      return run !== null && run !== old;
    }, failedId);
    const againId = runIdOf(page);
    await waitForRunStatus(page, "failed");
    const [failed, again] = await Promise.all([failedId, againId].map((id) => dev.api(`/studio/v1/runs/${encodeURIComponent(id)}`)));
    expect(again).toMatchObject({ threadId: failed.threadId, entryId: "checkout", status: "failed", policy: { rerunOf: failedId } });
    // A version of the failed turn (STUDIO-10X §4), never a turn of its own: its lineage names the run it repeats.
    expect(again.lineage).toMatchObject({ relation: "replay", parentRunId: failedId, parentCheckpointId: null, parentStep: null });
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${againId}"][data-turn="1"][data-version="2"]`);
    expect(await page.locator('[data-testid="turn"]').count(), "one turn, at its second version").toBe(1);
    expect(again.steps.find((step: { nodeId: string }) => step.nodeId === "input").input).toEqual(CHECKOUT_DECLINED);
    const runs = await dev.api(`/studio/v1/threads/${encodeURIComponent(failed.threadId)}/runs`);
    expect(runs.runs.map((run: { id: string }) => run.id)).toEqual([againId, failedId]);

    // The failed run opened again: still there, whole, with its retried node's attempts.
    const old = await watched.context.newPage();
    await old.goto(`${dev.url}/#/e/checkout?run=${encodeURIComponent(failedId)}&t=${dev.token}`);
    await waitForRunStatus(old, "failed");
    await old.waitForSelector('[data-node-id="charge"][data-status="failed"]');
    await old.waitForSelector('[data-node-id="input"][data-status="done"]');
    expect(await nodeStatuses(old)).toMatchObject({ input: "done", charge: "failed" });
    await old.locator('[data-node-id="charge"][data-testid="studio-node"]').click();
    await old.waitForSelector('[data-testid="step-view"][data-node-id="charge"]');
    expect(/· attempt 2 of 2$/.test(await old.locator('[data-testid="step-view-meta"]').textContent() ?? ""), "old tab step-view-meta: attempt 2 of 2").toBe(true);
    expectClean(watched);
    await watched.context.close();
  }, 120_000);

  // Last: it stops this block's omega dev and starts another on the same project (the key is the project's own).
  it("Run settings 'Only when the turn stops': a turn cut off before its end says no checkpoints were saved; no Continue, the composer sends again",
    async () => {
      const watched = await watchedContext(browser);
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await openEntry(page, "slow-steps");
      await openMenuItem(page, "run-options");
      await page.locator('[data-testid="option-durability"]').selectOption("exit");
      await page.locator(W5.done).click();
      await page.waitForSelector(W5.sheet, { state: "detached" });
      await page.waitForSelector(W5.runNote);
      expect(await page.locator(W5.runNote).textContent() === "Steps kept only when the turn stops", `${W5.runNote}: durability exit`).toBe(true);
      await startRun(page, "go");
      await page.waitForSelector('[data-node-id="step1"][data-status="running"]');
      const runId = runIdOf(page);
      const hash = new URL(page.url()).hash;
      expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).policy.durability).toBe("exit");
      await watched.context.close();
      // omega dev stops mid-run, before the run saved any checkpoint, then starts again.
      dev.child.kill("SIGKILL");
      await dev.exited;
      dev = await startDev(ws.project, ws.env);
      const again = await watchedContext(browser);
      const next = await again.context.newPage();
      await next.goto(dev.link);
      await next.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await next.evaluate((target) => { window.location.hash = target; }, hash);
      await next.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="interrupted"]`, { timeout: 30_000 });
      const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect([run.status, run.checkpoints.length]).toEqual(["interrupted", 0]);
      // The turn says why it cannot go on; nothing offers Continue (the server would refuse it), and the composer sends.
      await next.waitForSelector('[data-testid="no-checkpoints"]');
      expect(await next.locator('[data-testid="no-checkpoints"]').innerText() === "No steps were kept (kept only when a turn stops)", "no-checkpoints").toBe(true);
      expect(await next.locator('[data-testid="interrupted-line"]').count()).toBe(0);
      expect(await next.getByRole("button", { name: "Continue" }).count()).toBe(0);
      await next.waitForSelector('[data-testid="run-submit"]');
      expectClean(again);
      await again.context.close();
    }, 180_000);
});
