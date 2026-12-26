// W14's society view in Chromium, Firefox and WebKit against the BUILT `omega dev` on a copy of the Studio fixture
// project. The fixture's `society` entry runs a society tree whose role bidding model is scripted (a fixed score
// table: deterministic), as are its planner and workers. Nothing else is faked: the society runs in omega dev's
// worker, every event it journals reaches the run's durable log as a `custom` frame, and the page folds them. Every
// non-loopback request is aborted and recorded.
//
//   1. The server's frames are numbered 1..N and core's sequences run 0, 1, 2, ... with none missing; every roster
//      (`formed`) gives each role to its highest bid among the bids the server streamed; the page after the run
//      equals this test's own fold of every frame.
//   2. fake-detector: scrubbing to frame N shows exactly an independent fold (written here) of the first N frames;
//      Replay plays them back; a member's panel shows that moment.
//   3. After omega dev restarts, the replayed society equals the live one, from the same frames with the same ids.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, startRun, STUDIO_SELECTORS, waitForRunStatus } from "../src/testing/page-objects.js";
import { SOCIETY_SELECTORS as S, societyOnPage, societyScrubberOnPage, type SocietyOnPage } from "../src/society/society-page.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const INPUT = { deadlineDays: 14 };
const ENDED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

/** A society frame as this test reads it from the server's SSE text (its own parsing, not the protocol's). */
interface Wire {
  society: string; frame: number; after: number; type: string;
  sequence?: number; kind?: string; nodeId?: string | null; metadata?: Record<string, unknown> | null;
  role?: string; memberId?: string; outcome?: string; fitScore?: number | null; goal?: string;
  members?: Array<{ memberId: string; role: string }>; candidates?: Array<{ id: string; name: string }>; rootNodeId?: string | null;
}

async function serverFrames(dev: DevServer, runId: string): Promise<Array<{ id: string | undefined; frame: Wire }>> {
  const response = await fetch(`${dev.url}/studio/v1/runs/${encodeURIComponent(runId)}/stream?streamMode=custom`, {
    headers: { authorization: `Bearer ${dev.token}`, "last-event-id": "0" }
  });
  expect(response.status).toBe(200);
  const out: Array<{ id: string | undefined; frame: Wire }> = [];
  for (const block of (await response.text()).split("\n\n")) {
    if (/^event: (.*)$/m.exec(block)?.[1] !== "custom") continue;
    const data = JSON.parse(/^data: (.*)$/m.exec(block)![1]!) as { data: { name: string; data: Wire } };
    if (data.data.name === "omega.society") out.push({ id: /^id: (.*)$/m.exec(block)?.[1], frame: data.data.data });
  }
  return out;
}

/**
 * The society after the first `n` frames, folded independently: each member's team is its role in the latest roster naming
 * it, and its status is its last task's, or what it waits for when it never had one; nodes come from expansions and rosters.
 */
function foldFirst(frames: readonly Wire[], n: number): SocietyOnPage {
  const members = new Map<string, { name: string; role: string; task: string }>();
  const nodes = new Map<string, { parentId: string; status: string; verified: string; members: string }>();
  let root: string | null = null;
  let ended = false;
  const member = (id: string) => members.get(id) ?? members.set(id, { name: id, role: "", task: "" }).get(id)!;
  const node = (id: string) => nodes.get(id) ?? nodes.set(id, { parentId: "", status: "active", verified: "", members: "" }).get(id)!;
  for (const frame of frames.slice(0, n)) {
    if (frame.type === "start") {
      root = frame.rootNodeId ?? null;
      if (root !== null) node(root);
      for (const { id, name } of frame.candidates!) member(id).name = name;
    }
    if (frame.type === "end") ended = true;
    if (frame.type === "bid") member(frame.memberId!);
    if (frame.type === "formed") {
      node(frame.nodeId!).members = String(frame.members!.length);
      for (const { memberId, role } of frame.members!) member(memberId).role = role;
    }
    if (frame.type !== "event") continue;
    const meta = frame.metadata ?? {};
    if (frame.kind === "agent.society.expanded" && typeof meta.parentId === "string") node(meta.parentId);
    const at = node(frame.nodeId!);
    if (frame.kind === "agent.society.expanded" && typeof meta.parentId === "string") at.parentId = meta.parentId;
    if (frame.kind === "agent.society.contracted") at.status = "contracted";
    if (frame.kind === "agent.negotiation.updated" && typeof meta.verifiedOk === "boolean") at.verified = String(meta.verifiedOk);
    if (typeof meta.memberId !== "string") continue;
    if (frame.kind === "agent.task.delegated" || frame.kind === "agent.task.progress") member(meta.memberId).task = "running";
    if (frame.kind === "agent.task.completed") member(meta.memberId).task = meta.ok === false ? "failed" : "ok";
  }
  const status = ({ role, task }: { role: string; task: string }) =>
    task !== "" ? task : role !== "" ? "No task yet" : ended ? "Not chosen" : "Waiting";
  const teams = new Map<string, Map<string, number>>();
  for (const item of members.values()) {
    const counts = teams.get(item.role || "unassigned") ?? new Map<string, number>();
    const word = status(item).toLowerCase();
    teams.set(item.role || "unassigned", counts.set(word, (counts.get(word) ?? 0) + 1));
  }
  return {
    teams: [...teams].map(([team, counts]) => ({
      team, size: `${[...counts.values()].reduce((sum, count) => sum + count, 0)} members`,
      statuses: [...counts].map(([word, count]) => `${count} ${word}`).join(" · ")
    })),
    members: [...members].map(([memberId, item]) => ({ memberId, name: item.name, status: status(item), team: item.role || "Unassigned" })),
    nodes: [...nodes].map(([nodeId, item]) => ({ nodeId, ...item }))
      .sort((a, b) => (a.nodeId === root ? -1 : b.nodeId === root ? 1 : 0))
  };
}

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

function expectClean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

async function axeSerious(page: Page): Promise<string[]> {
  // Settled: nothing but an endless pulse (a working card) is still animating.
  await page.waitForFunction(() => document.getAnimations()
    .every((animation) => animation.playState !== "running" || animation.effect?.getTiming().iterations === Infinity), undefined, { timeout: 5_000 });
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

/** Waits until the page has every frame the server streams for the run, and returns them. */
async function settled(page: Page, dev: DevServer, runId: string): Promise<Wire[]> {
  const frames = (await serverFrames(dev, runId)).map((item) => item.frame);
  await page.waitForFunction((count) => document.querySelector('[data-testid="society-scrubber"]')?.getAttribute("data-count") === String(count),
    frames.length, { timeout: 30_000 });
  return frames;
}

async function scrubTo(page: Page, position: number): Promise<void> {
  await page.locator(S.range).fill(String(position));
  await page.waitForFunction((wanted) => document.querySelector('[data-testid="society-scrubber"]')?.getAttribute("data-position") === String(wanted),
    position, { timeout: 10_000 });
}

/** Records, at every animation frame, each change of the number of society chips and member cards, with the run's status. */
function recordGrowth(page: Page): Promise<void> {
  return page.evaluate(() => {
    const samples: Array<{ frame: number; nodes: number; formed: number; status: string }> = [];
    (window as unknown as { __societyGrowth: typeof samples }).__societyGrowth = samples;
    let frame = 0;
    const look = () => {
      frame += 1;
      const nodes = document.querySelectorAll('[data-testid="society-node"]').length;
      const formed = document.querySelectorAll('[data-testid="society-node"]:not([data-members=""])').length;
      const status = document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") ?? "";
      const last = samples.at(-1);
      if (last === undefined || last.nodes !== nodes || last.formed !== formed || last.status !== status) samples.push({ frame, nodes, formed, status });
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
}

describe.each(e2eEngines())("Society view in %s (built omega dev; scripted bidding model, planner and workers (deterministic))", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let runId = "";
  let live: SocietyOnPage | undefined;
  let elapsed: string[] = [];
  /** The Elapsed column, top to bottom. */
  const elapsedOnPage = (page: Page) => page.locator(`${S.memberRow} td:nth-child(5)`).allInnerTexts();

  beforeAll(async () => {
    ws = await workspace(`society-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("the society evolves live; sequences are contiguous from 0; rosters follow the streamed bids; the page equals the fold", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.locator(STUDIO_SELECTORS.entryRow("society")).click();
    await page.waitForSelector(S.view);
    await page.locator(STUDIO_SELECTORS.inputEditor).waitFor();
    expect(await page.locator(S.member).count()).toBe(0);
    await recordGrowth(page);
    await startRun(page, INPUT);
    await waitForRunStatus(page, "succeeded", 60_000);
    runId = runIdOf(page);
    type Sample = { nodes: number; formed: number; status: string };
    const growth = await page.evaluate(() => [...((window as unknown as { __societyGrowth?: Sample[] }).__societyGrowth ?? [])]);
    console.info(`[${engine}] society chips by frame while the run executed: ${JSON.stringify(growth)}`);
    const during = growth.filter((sample) => !ENDED.has(sample.status) && sample.nodes > 0);
    expect(new Set(during.map((sample) => `${sample.nodes}:${sample.formed}`)).size, JSON.stringify(growth)).toBeGreaterThanOrEqual(3);

    const frames = await settled(page, dev, runId);
    expect(frames.map((frame) => frame.frame)).toEqual(frames.map((_, index) => index + 1));
    const events = frames.filter((frame) => frame.type === "event");
    expect(events.map((frame) => frame.sequence)).toEqual(events.map((_, index) => index));
    expect(new Set(frames.map((frame) => frame.society)).size).toBe(1);
    const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
    const result = run.steps.find((step: { nodeId: string }) => step.nodeId === "society").output.content;
    expect(result).toMatchObject({ protocol: "studio-society/1", succeeded: true, events: events.length, society: frames[0]!.society });
    // Each roster gives every role to that node's highest bid, as the server streamed the bids.
    const rosters = frames.filter((frame) => frame.type === "formed");
    expect(rosters.length).toBeGreaterThanOrEqual(4);
    for (const roster of rosters) {
      const bids = frames.filter((frame) => frame.type === "bid" && frame.nodeId === roster.nodeId && frame.outcome === "bid");
      const best = (role: string) => bids.filter((bid) => bid.role === role).sort((a, b) => b.fitScore! - a.fitScore!)[0]?.memberId;
      expect(roster.members!.map((item) => [item.role, item.memberId])).toEqual(roster.members!.map((item) => [item.role, best(item.role)]));
    }
    expect(events.some((frame) => frame.kind === "agent.society.expanded" && frame.metadata?.trigger === "grow-on-struggle")).toBe(true);
    live = await societyOnPage(page);
    expect(live).toEqual(foldFirst(frames, frames.length));
    // Dee only bid and Ada had a seat but no task: neither is running once the society finished.
    expect((await societyScrubberOnPage(page)).position).toBe(frames.length);
    expect(live.members.map(({ memberId, status, team }) => [memberId, status, team])).toEqual([
      ["ada", "No task yet", "implementer"], ["ben", "ok", "critic"], ["cy", "ok", "researcher"], ["dee", "Not chosen", "Unassigned"]
    ]);
    expect(await page.locator(S.canvas).innerText()).not.toMatch(/running/iu);
    elapsed = await elapsedOnPage(page);
    expect(elapsed).toEqual(["—", expect.stringMatching(/^[1-9]\d*s$/u), expect.stringMatching(/^[1-9]\d*s$/u), "—"]);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const { memberId, name } of live.members) {
        const cell = page.locator(`${S.memberId(memberId)} td`).first();
        await cell.scrollIntoViewIfNeeded();
        expect(await cell.innerText()).toBe(name);
        const box = (await cell.boundingBox())!;
        expect(box.x, `${name} at ${width} px`).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, `${name} at ${width} px`).toBeLessThanOrEqual(width);
      }
      // Beside "Needs you" on a wide screen, under it and as wide as it on a phone.
      const needs = (await page.locator(S.needsYou).boundingBox())!;
      const table = (await page.locator(S.memberTable).boundingBox())!;
      if (width === 1280) expect(table.x).toBeGreaterThan(needs.x + needs.width);
      else {
        expect(table.y).toBeGreaterThan(needs.y + needs.height);
        expect([table.x, table.width]).toEqual([needs.x, needs.width]);
      }
      await page.screenshot({ path: path.join(artifactsDir(), `society-${engine}-done-${width}.png`), caret: "initial" });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    expect(await calmViolations(page)).toEqual([]);
    expectClean(watched);
    await page.screenshot({ path: path.join(artifactsDir(), `society-${engine}-done.png`), caret: "initial" });
    await watched.context.close();
  }, 120_000);

  it("fake-detector: scrubbing to frame N shows an independent fold of the first N frames; Replay plays them back; panels show that moment", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(`${dev.url}/#/e/society?run=${encodeURIComponent(runId)}&t=${dev.token}`);
    await page.waitForSelector(S.view);
    const frames = await settled(page, dev, runId);
    const count = frames.length;
    expect(await societyScrubberOnPage(page)).toMatchObject({ position: count, count, meta: `Event ${count} of ${count}` });
    const firstFormed = frames.findIndex((frame) => frame.type === "formed") + 1;
    const grown = frames.findIndex((frame) => frame.type === "event" && frame.metadata?.trigger === "grow-on-struggle") + 1;
    for (const n of [1, 2, 3, 6, firstFormed - 1, firstFormed, Math.floor(count / 2), grown, count - 2, count - 1]) {
      await scrubTo(page, n);
      expect(await societyOnPage(page), `frame ${n}`).toEqual(foldFirst(frames, n));
      expect((await societyScrubberOnPage(page)).meta).toBe(`Event ${n} of ${count}`);
    }
    // The keyboard moves it too: Home is the first frame, ] the next.
    await page.locator(S.canvas).click({ position: { x: 4, y: 4 } });
    await page.keyboard.press("Home");
    await page.waitForFunction(() => document.querySelector('[data-testid="society-scrubber"]')?.getAttribute("data-position") === "1");
    await page.keyboard.press("]");
    await page.waitForFunction(() => document.querySelector('[data-testid="society-scrubber"]')?.getAttribute("data-position") === "2");
    expect(await societyOnPage(page)).toEqual(foldFirst(frames, 2));

    // Cy's panel just after the first roster: a researcher holding nothing, with the bids made so far; then at the end.
    await scrubTo(page, firstFormed);
    await page.locator(S.memberId("cy")).click();
    await page.waitForSelector(S.panel);
    expect(await page.locator('[data-testid="society-role"]').textContent()).toBe("Researcher");
    const bidsSoFar = frames.slice(0, firstFormed).filter((frame) => frame.type === "bid" && frame.memberId === "cy").length;
    expect(await page.locator(S.bid).count()).toBe(bidsSoFar);
    await page.locator(S.tab("messages")).click();
    const sequences = await page.locator(S.message).evaluateAll((items) => items.map((item) => Number((item as HTMLElement).dataset.sequence)));
    expect(sequences.length).toBeGreaterThan(0);
    expect(sequences.length).toBeLessThanOrEqual(20);
    expect(sequences).toEqual([...sequences].sort((a, b) => b - a));
    await page.locator(S.tab("cost")).click();
    expect(await page.locator('[data-testid="society-tasks"]').textContent()).toMatch(/^\d+ given · \d+ done$/);
    expect(new URL(page.url()).hash).toContain("tab=cost");
    // The run is over: an earlier event offers nothing to steer or stop.
    expect(await page.locator('[data-testid="society-controls"]').count()).toBe(0);
    expect(await calmViolations(page)).toEqual([]);
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      expect(await axeSerious(page), `axe on the society with a member's panel (${theme})`).toEqual([]);
    }

    // Replay starts at the first frame and plays forward to the latest; nothing runs again.
    await scrubTo(page, count - 1);
    const runsBefore = (await dev.api("/studio/v1/runs")).runs.length;
    await page.locator(S.replay).click();
    const seen: number[] = [];
    for (let reads = 0; reads < 2_000; reads += 1) {
      const { position } = await societyScrubberOnPage(page);
      if (seen.at(-1) !== position) seen.push(position);
      if (position === count && seen.length > 3 && (await page.locator(S.replay).textContent()) === "Replay") break;
      await page.waitForTimeout(20);
    }
    expect(seen.length, `positions seen during Replay: ${seen.join(",")}`).toBeGreaterThan(3);
    expect(seen.slice(1)).toEqual([...seen.slice(1)].sort((a, b) => a - b));
    expect(seen.at(-1)).toBe(count);
    expect(await societyOnPage(page)).toEqual(foldFirst(frames, count));
    expect((await dev.api("/studio/v1/runs")).runs.length).toBe(runsBefore);
    expectClean(watched);
    // After the checks: WebKit reports the style element a screenshot adds as a CSP violation.
    await page.locator(S.memberId("cy")).click();
    for (const theme of ["light", "dark"] as const) {
      await setTheme(page, theme);
      await page.screenshot({ path: path.join(artifactsDir(), `society-${engine}-panel-${theme}.png`), caret: "initial" });
    }
    await watched.context.close();
  }, 180_000);

  it("after omega dev restarts, the replayed society equals the live one, from the same frames and ids", async () => {
    const before = await serverFrames(dev, runId);
    dev.child.kill("SIGTERM");
    await dev.exited;
    dev = await startDev(ws.project, ws.env);
    const replayed = await serverFrames(dev, runId);
    expect(replayed).toEqual(before);
    const events = replayed.filter((item) => item.frame.type === "event");
    expect(events.map((item) => item.frame.sequence)).toEqual(events.map((_, index) => index));
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    await page.goto(`${dev.url}/#/e/society?run=${encodeURIComponent(runId)}&t=${dev.token}`);
    await page.waitForSelector(S.view);
    await settled(page, dev, runId);
    expect(await societyOnPage(page)).toEqual(live);
    expect(await elapsedOnPage(page)).toEqual(elapsed);
    expectClean(watched);
    await watched.context.close();
  }, 120_000);

  it("a run cut off with its process says that it stopped without an end, and nobody needs you", async () => {
    let watched = await watchedContext(browser);
    let page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.locator(STUDIO_SELECTORS.entryRow("society")).click();
    await page.locator(STUDIO_SELECTORS.inputEditor).waitFor();
    await startRun(page, INPUT);
    await page.locator(S.member, { hasText: "running" }).first().waitFor();
    const cutRunId = runIdOf(page);
    dev.child.kill("SIGKILL");
    await dev.exited;
    await watched.context.close();

    dev = await startDev(ws.project, ws.env);
    watched = await watchedContext(browser);
    page = await watched.context.newPage();
    await page.goto(`${dev.url}/#/e/society?run=${encodeURIComponent(cutRunId)}&t=${dev.token}`);
    await page.locator('[data-testid="society-cut-off"]').waitFor();
    const frames = await settled(page, dev, cutRunId);
    expect(frames.some((frame) => frame.type === "end")).toBe(false);
    const statuses = (await societyOnPage(page)).members.map((item) => item.status);
    expect(statuses).toContain("stopped");
    expect(statuses).not.toContain("running");
    expect(statuses).not.toContain("stalled");
    expect(await page.locator(S.needsYou).innerText()).toContain("Nothing needs attention.");
    expect(await calmViolations(page)).toEqual([]);
    expectClean(watched);
    await page.screenshot({ path: path.join(artifactsDir(), `society-${engine}-cut-off.png`), caret: "initial" });

    // Continue runs the society again, as one of its own: nobody stays stopped, and the note goes.
    await page.locator("button", { hasText: /^Continue/ }).first().click();
    await page.getByTestId("continue-again-confirm").click(); // the step that was at work runs again (run/ContinueAgain.tsx)
    await page.locator('[data-testid="society-cut-off"]').waitFor({ state: "detached" });
    await expect.poll(async () => (await serverFrames(dev, cutRunId)).at(-1)?.frame.type, { timeout: 60_000 }).toBe("end");
    const again = await settled(page, dev, cutRunId);
    expect(new Set(again.map((frame) => frame.society)).size).toBe(2);
    const second = again.filter((frame) => frame.society !== frames[0]!.society);
    expect(await societyOnPage(page)).toEqual(foldFirst(second, second.length));
    expect(await page.locator(S.needsYou).innerText()).toContain("Nothing needs attention.");
    expectClean(watched);
    await watched.context.close();
  }, 120_000);
});
