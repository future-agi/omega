// W7: runs changed or started OUTSIDE the open page, end to end, in Chromium, Firefox and WebKit (Playwright 1.60.0)
// against the BUILT `omega dev` (its worker runs the fixture project's code). Function models (deterministic):
// `support-tools`'s model calls the destructive write_file, which waits for a person; `slow-steps` takes about 2.5 s.
// Page A shows a run; the API (as a script would) and a second page (another tab) continue, decide, cancel and start
// runs, and omega dev restarts. Every time, within 2 s of the server's records reaching the new state, every surface on
// page A says what the server says by the one rule: the header's word and its one action (one that applies), the
// canvas's asking step, the node panel's Calls, the trace drawer's run, the rail's run row and thread mark, and the
// "N waiting for you" count; and the run bar says nothing untrue beside them: no "Reconnecting…" while nothing
// reconnects, and no old failure. While a scenario runs, page A's header and the run's rail row never disagree for 2 s.
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page
// error. Fake detector: writes.log holds exactly the writes the approvals allowed.

import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, waitForRunStatus, turnAction } from "../src/testing/page-objects.js";
import {
  artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName,
  type WatchedContext
} from "./harness.js";

const AGREE_MS = 2_000;
// The run's one action in the composer (STUDIO-10X §6.4): Stop while it runs, Continue when paused or interrupted;
// while it waits the decision card holds the action, and once it ended the composer offers Send (not a run action).
const ACTION_WORD: Readonly<Record<string, string | null>> = {
  running: "Stop", waiting: null, paused: "Continue", interrupted: "Continue", succeeded: null, failed: null, cancelled: null
};

interface Truth { run: string; thread: string; badge: number; toolWaiting: boolean }
interface Screen {
  header: string | null; action: string | null; nodes: Record<string, string | null>; row: string | null; mark: string | null;
  badge: number; decisionOpen: boolean; tool: string | null; traceRun: string | null; reconnecting: boolean; problem: string | null;
}

describe.each(e2eEngines())("W7 runs changed elsewhere in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let outbox: string;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace(`elsewhere-${engine}`);
    outbox = path.join(ws.dir, "outbox");
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const writes = () => existsSync(path.join(outbox, "writes.log")) ? readFileSync(path.join(outbox, "writes.log"), "utf8").split("\n").filter(Boolean) : [];
  async function send(route: string, body?: unknown, async = false): Promise<any> {
    const response = await fetch(dev.url + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${dev.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(async ? { prefer: "respond-async" } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`);
    return response.json();
  }
  const newThread = async (entryId: string) => (await send("/studio/v1/threads", { entryId })).id as string;
  const runOn = async (threadId: string, input: unknown, extra: object = {}) =>
    (await send(`/studio/v1/threads/${threadId}/runs`, { input, ...extra }, true)).id as string;
  const pendingTool = async (runId: string) => (await send(`/studio/v1/interrupts?runId=${runId}`)).interrupts
    .find((item: { kind: string }) => item.kind === "tool") as { id: string } | undefined;

  /** What the server says now, by the rule every view shows: three reads, repeated until two in a row agree. */
  async function truth(threadId: string, runId: string): Promise<Truth> {
    let before = await read(threadId, runId);
    for (let tries = 0; tries < 50; tries += 1) {
      const now = await read(threadId, runId);
      if (JSON.stringify(now) === JSON.stringify(before)) return now;
      before = now;
    }
    return before;
  }

  async function read(threadId: string, runId: string): Promise<Truth> {
    const run = await send(`/studio/v1/runs/${runId}`);
    const thread = await send(`/studio/v1/threads/${threadId}`);
    const pending = (await send("/studio/v1/interrupts")).interrupts as Array<{ runId: string; kind: string }>;
    const toolWaiting = pending.some((item) => item.runId === runId && item.kind === "tool");
    return { run: toolWaiting && run.status === "running" ? "waiting" : run.status, thread: thread.status, toolWaiting,
      badge: pending.filter((item) => item.kind !== "breakpoint").length };
  }

  const screen = (page: Page, threadId: string, runId: string): Promise<Screen> => page.evaluate(([thread, run]) => {
    const row = document.querySelector(`[data-testid="thread-row"][data-thread-id="${thread}"]`);
    const badge = document.querySelector('[data-testid="waiting-badge"]')?.textContent?.trim() ?? "";
    return {
      header: document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") ?? null,
      action: document.querySelector('[data-testid="run-action"]')?.textContent?.trim() ?? null,
      nodes: Object.fromEntries([...document.querySelectorAll('[data-testid="studio-node"]')].map((node) => [node.getAttribute("data-node-id"),
        node.getAttribute("data-status")])),
      row: row?.querySelector(`[data-testid="thread-run"][data-run-id="${run}"]`)?.getAttribute("data-status") ?? null,
      mark: row?.getAttribute("data-status") ?? null,
      badge: badge === "" ? 0 : Number(badge.split(" ")[0]),
      decisionOpen: document.querySelector('[data-testid="decision-panel"]') !== null,
      tool: document.querySelector('[data-testid="call"][data-kind="tool"]')?.getAttribute("data-status") ?? null,
      traceRun: document.querySelector('[data-testid="trace-span"][data-kind="run"]')?.getAttribute("data-status") ?? null,
      reconnecting: document.querySelector('[data-testid="reconnecting"]') !== null,
      problem: document.querySelector('[data-testid="run-problem"]')?.textContent ?? null
    };
  }, [threadId, runId] as const);

  /** What on the screen disagrees with the server (empty: every surface agrees). */
  function disagreements(seen: Screen, now: Truth, surfaces: { calls: boolean; trace: boolean }): string[] {
    const out: string[] = [];
    if (seen.header !== now.run) out.push(`header ${seen.header}`);
    if (seen.row !== now.run) out.push(`rail row ${seen.row}`);
    if (seen.mark !== now.thread) out.push(`mark ${seen.mark} (server ${now.thread})`);
    if (seen.badge !== now.badge) out.push(`badge ${seen.badge} (server ${now.badge})`);
    const action = ACTION_WORD[now.run] ?? null;
    if (seen.action !== action) out.push(`action ${seen.action} (applies: ${action})`);
    if (now.run === "waiting" && seen.nodes.assist !== "waiting") out.push(`canvas assist ${seen.nodes.assist}`);
    if (!["running", "waiting"].includes(now.run) && Object.values(seen.nodes).includes("running")) out.push("a canvas node runs");
    if (surfaces.calls && now.toolWaiting && seen.tool !== "waiting") out.push(`Calls tool ${seen.tool}`);
    if (surfaces.calls && now.run === "succeeded" && seen.tool !== "succeeded") out.push(`Calls tool ${seen.tool}`);
    if (surfaces.trace && seen.traceRun !== now.run) out.push(`trace run ${seen.traceRun}`);
    // Nothing reconnects once every status agrees (the page has the server's word), and no failure is current.
    if (seen.reconnecting) out.push("run bar says Reconnecting…");
    if (seen.problem !== null) out.push(`run bar says ${seen.problem}`);
    return out;
  }

  /**
   * Waits for the server to reach `settled`, then for page A to agree on every surface with what the server says then
   * (read again each time, so a read that raced the change cannot stand in for the truth); returns how long it took.
   */
  async function agreeWithin(page: Page, threadId: string, runId: string, settled: (now: Truth) => boolean, surfaces = { calls: false, trace: false }) {
    let now = await truth(threadId, runId);
    for (const until = Date.now() + 30_000; !settled(now); now = await truth(threadId, runId)) {
      if (Date.now() > until) throw new Error(`the server never settled: ${JSON.stringify(now)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const began = Date.now();
    let last: string[] = [];
    while (Date.now() - began <= AGREE_MS) {
      const seen = await screen(page, threadId, runId);
      now = await truth(threadId, runId);
      last = disagreements(seen, now, surfaces);
      if (last.length === 0 && settled(now)) return Date.now() - began;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`page A still disagrees ${AGREE_MS} ms after the server settled; the server says ${JSON.stringify(now)}: ${last.join("; ")}`);
  }

  /** Page A goes on agreeing with the server on every surface for `ms` (sampled every 250 ms): nothing stale comes back. */
  async function holdsFor(page: Page, threadId: string, runId: string, ms: number): Promise<void> {
    for (const until = Date.now() + ms; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 250))) {
      const seen = await screen(page, threadId, runId);
      const off = disagreements(seen, await truth(threadId, runId), { calls: false, trace: false });
      if (off.length > 0) throw new Error(`page A stopped agreeing with the server: ${off.join("; ")}`);
    }
  }

  /** Samples page A while a scenario runs: the longest time its header and the run's rail row disagreed. */
  function watchHeaderAndRow(page: Page, threadId: string, runId: string) {
    let longest = 0;
    let since: number | undefined;
    let stopped = false;
    const done = (async () => {
      while (!stopped) {
        const seen = await screen(page, threadId, runId).catch(() => undefined);
        const now = Date.now();
        if (seen !== undefined && seen.header !== null && seen.row !== null && seen.header !== seen.row) since ??= now;
        else since = undefined;
        if (since !== undefined) longest = Math.max(longest, now - since);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })();
    return async () => { stopped = true; await done; return longest; };
  }

  /** Every page this test opened made no non-loopback request and saw no CSP violation or page error; then they close. */
  async function cleanPages(): Promise<void> {
    for (const watched of contexts.splice(0)) {
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
  }

  async function openPage(threadId: string, runId: string | undefined): Promise<Page> {
    const watched = await watchedContext(browser);
    contexts.push(watched);
    const page = await watched.context.newPage();
    // The threads rail is closed by default (the story and the map share the screen); these checks read its rows.
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    const run = runId === undefined ? "" : `?run=${encodeURIComponent(runId)}`;
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(threadId)}${run}`);
    await page.waitForSelector(S.flowNode);
    await page.waitForSelector(`${S.threadRow}[data-thread-id="${threadId}"]`);
    return page;
  }
  /**
   * The turn's Timing (the answer's ⋯, over the map), then assist's step view with every call (the story's column), by
   * its link (`node=assist&tab=calls`): the drawer stays open while the page moves within the same run.
   */
  async function openCallsAndTrace(page: Page, threadId: string, runId: string): Promise<void> {
    await turnAction(page, "timing");
    await page.waitForSelector(S.traceSpan);
    await page.evaluate((hash) => { window.location.hash = hash; },
      `#/t/${encodeURIComponent(threadId)}?run=${encodeURIComponent(runId)}&node=assist&tab=calls`);
    await page.waitForSelector(`${S.stepView}[data-node-id="assist"]`);
    await page.waitForSelector(S.nodeCalls);
    await page.waitForSelector(S.traceSpan);
  }

  it("a paused run continued from the API waits on write_file, then a second page approves it: page A agrees on every surface within 2 s", async () => {
    const threadId = await newThread("support-tools");
    const runId = await runOn(threadId, { note: "From elsewhere.", file: "elsewhere-1.txt" }, { breakpoints: { before: ["assist"] } });
    await expect.poll(async () => (await send(`/studio/v1/runs/${runId}`)).status, { timeout: 30_000 }).toBe("paused");
    const page = await openPage(threadId, runId);
    await waitForRunStatus(page, "paused");
    await openCallsAndTrace(page, threadId, runId);
    await agreeWithin(page, threadId, runId, (now) => now.run === "paused", { calls: false, trace: true });
    const stop = watchHeaderAndRow(page, threadId, runId);
    const paused = await send(`/studio/v1/runs/${runId}`);
    await send(`/studio/v1/runs/${runId}/continue`, { checkpointId: paused.lastCheckpointId }, true);
    const waited = await agreeWithin(page, threadId, runId, (now) => now.toolWaiting, { calls: true, trace: true });
    // In the 240 px rail the mark has its own line: "Waiting for you" never cuts the thread's name short.
    const label = await page.evaluate((id) => {
      const row = document.querySelector(`[data-testid="thread-row"][data-thread-id="${id}"]`)!;
      const name = row.querySelector(".thread-label") as HTMLElement;
      return { rail: Math.round(row.closest("aside")!.getBoundingClientRect().width), cut: name.scrollWidth > name.clientWidth, text: name.textContent,
        mark: row.querySelector('[data-testid="thread-status"]')?.textContent };
    }, threadId);
    expect(label).toMatchObject({ rail: 240, cut: false, mark: "Waiting for you" });
    if (engine === "chromium") await page.screenshot({ path: path.join(artifactsDir(), `w7-elsewhere-continued-${engine}.png`), caret: "initial" });
    const second = await openPage(threadId, runId);
    await second.waitForSelector(S.decisionApprove);
    await second.locator(S.decisionApprove).click();
    const finished = await agreeWithin(page, threadId, runId, (now) => now.run === "succeeded", { calls: true, trace: true });
    expect(await stop(), "the longest time page A's header and its rail row disagreed (ms)").toBeLessThan(AGREE_MS);
    expect(writes().filter((line) => line.includes("elsewhere-1.txt"))).toHaveLength(1);
    expect([waited, finished].every((ms) => ms <= AGREE_MS)).toBe(true);
    await cleanPages();
  }, 120_000);

  it("Continue pressed on page A: from the press until the run waits on write_file, no frame offers Continue again", async () => {
    const threadId = await newThread("support-tools");
    const runId = await runOn(threadId, { note: "Pressed here.", file: "elsewhere-2.txt" }, { breakpoints: { before: ["assist"] } });
    await expect.poll(async () => (await send(`/studio/v1/runs/${runId}`)).status, { timeout: 30_000 }).toBe("paused");
    const page = await openPage(threadId, runId);
    await waitForRunStatus(page, "paused");
    expect(await page.locator(S.runAction).textContent()).toBe("Continue");
    // Every animation frame from the press on: the action's word and whether it can be pressed.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __actions: string[] }).__actions = seen;
      const look = () => {
        const button = document.querySelector<HTMLButtonElement>('[data-testid="run-action"]');
        const entry = button === null ? "none" : `${button.textContent?.trim()}${button.disabled ? " (busy)" : ""}`;
        if (seen.at(-1) !== entry) seen.push(entry);
        if (seen.length < 50) requestAnimationFrame(look);
      };
      look();
    });
    await page.locator(S.runAction).click();
    await agreeWithin(page, threadId, runId, (now) => now.toolWaiting);
    await page.waitForTimeout(500);
    const frames = await page.evaluate(() => (window as unknown as { __actions: string[] }).__actions);
    expect(frames[0], "before the press").toBe("Continue");
    expect(frames.slice(1).filter((entry) => entry === "Continue"), `every frame after the press: ${frames.join(" -> ")}`).toEqual([]);
    expect(frames.at(-1), `ends on the decision card: ${frames.join(" -> ")}`).toBe("none");
    await send(`/studio/v1/interrupts/${encodeURIComponent((await pendingTool(runId))!.id)}/resolve`, { decision: "reject", reason: "test" });
    await cleanPages();
  }, 120_000);

  it("runs started from the API and from a second page on the thread page A shows are in its rail as Running while they run, then Done", async () => {
    const threadId = await newThread("slow-steps");
    const first = await runOn(threadId, {});
    await expect.poll(async () => (await send(`/studio/v1/runs/${first}`)).status, { timeout: 30_000 }).toBe("succeeded");
    const page = await openPage(threadId, first);
    await waitForRunStatus(page, "succeeded");
    const rowOf = (runId: string) => page.evaluate(([thread, run]) => {
      const row = document.querySelector(`[data-testid="thread-row"][data-thread-id="${thread}"]`);
      return [row?.querySelector(`[data-testid="thread-run"][data-run-id="${run}"]`)?.getAttribute("data-status") ?? null, row?.getAttribute("data-status")];
    }, [threadId, runId] as const);
    const followRun = async (runId: string) => {
      await expect.poll(async () => (await send(`/studio/v1/runs/${runId}`)).status, { timeout: 30_000, interval: 25 }).toBe("running");
      const began = Date.now();
      await expect.poll(() => rowOf(runId), { timeout: AGREE_MS, interval: 50 }).toEqual(["running", "busy"]);
      const shownAfter = Date.now() - began;
      // Still running on the server when the row said so (the run takes about 2.5 s).
      expect((await send(`/studio/v1/runs/${runId}`)).status).toBe("running");
      await expect.poll(async () => (await send(`/studio/v1/runs/${runId}`)).status, { timeout: 30_000, interval: 25 }).toBe("succeeded");
      await expect.poll(() => rowOf(runId), { timeout: AGREE_MS, interval: 50 }).toEqual(["succeeded", "idle"]);
      return shownAfter;
    };
    const fromApi = await runOn(threadId, {});
    expect(await followRun(fromApi)).toBeLessThanOrEqual(AGREE_MS);
    // Opened with no run, a conversation follows its newest one; the composer's Run sends slow-steps' input again.
    const second = await openPage(threadId, undefined);
    await second.waitForFunction((last) => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("run") === last, fromApi);
    await second.waitForSelector(S.runSubmit);
    await second.locator(S.runSubmit).click();
    await second.waitForFunction((last) => ![null, last].includes(new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("run")), fromApi);
    const fromPage = await second.evaluate(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("run")!);
    expect(await followRun(fromPage)).toBeLessThanOrEqual(AGREE_MS);
    // Page A's header still shows its own run, Done.
    expect(await page.locator(S.runStatus).getAttribute("data-status")).toBe("succeeded");
    await cleanPages();
  }, 120_000);

  it("a run waiting on write_file cancelled from the API: page A says Cancelled on every surface within 2 s", async () => {
    const threadId = await newThread("support-tools");
    const runId = await runOn(threadId, { note: "Cancel me.", file: "elsewhere-3.txt" });
    await expect.poll(async () => (await pendingTool(runId)) !== undefined, { timeout: 30_000 }).toBe(true);
    const page = await openPage(threadId, runId);
    await agreeWithin(page, threadId, runId, (now) => now.toolWaiting);
    const stop = watchHeaderAndRow(page, threadId, runId);
    await send(`/studio/v1/runs/${runId}/cancel`, {});
    expect(await agreeWithin(page, threadId, runId, (now) => now.run === "cancelled")).toBeLessThanOrEqual(AGREE_MS);
    expect(await stop()).toBeLessThan(AGREE_MS);
    expect(writes().filter((line) => line.includes("elsewhere-3.txt"))).toHaveLength(0);
    await cleanPages();
  }, 120_000);

  it("omega dev restarts while page A shows a tool wait: with the new key every surface says Interrupted; a Continue from the API waits again", async () => {
    const threadId = await newThread("support-tools");
    const runId = await runOn(threadId, { note: "Across a restart.", file: "elsewhere-4.txt" });
    await expect.poll(async () => (await pendingTool(runId)) !== undefined, { timeout: 30_000 }).toBe(true);
    const page = await openPage(threadId, runId);
    await agreeWithin(page, threadId, runId, (now) => now.toolWaiting);
    const worker = (await send("/studio/v1/info")).worker?.pid as number | undefined;
    dev.child.kill("SIGKILL");
    if (worker !== undefined) { try { process.kill(worker, "SIGKILL"); } catch { /* already gone */ } }
    await dev.exited;
    await page.waitForSelector(`${S.gate}[data-gate="unreachable"]`, { timeout: 30_000 });
    // A plain restart keeps the project's key (OD-1 b); this test is about the new-key gate, so the restart rotates it.
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox }, dev.port, ["--new-key"]);
    await page.locator(S.gatePrimary).click();
    await page.waitForSelector(`${S.gate}[data-gate="rejected"]`);
    // Behind the gate, no failure from the outage is kept: the gate says what happened.
    expect(await page.locator('[data-testid="run-problem"]').count(), "a failure from the outage behind the gate").toBe(0);
    // From the new key on, no frame shows a failure from before the restart beside what the run says after it.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { __problems: string[] }).__problems = seen;
      new MutationObserver(() => {
        const problem = document.querySelector('[data-testid="run-problem"]');
        if (problem !== null) seen.push(problem.textContent ?? "");
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
    await page.locator(S.gateKey).fill(dev.link);
    await page.locator(S.gatePrimary).click();
    await agreeWithin(page, threadId, runId, (now) => now.run === "interrupted");
    // The run bar keeps saying only that: no "Reconnecting…" from the stream the restart cut, no failure from the outage.
    await holdsFor(page, threadId, runId, 3_000);
    expect(await page.evaluate(() => (window as unknown as { __problems: string[] }).__problems), "a failure shown after the new key").toEqual([]);
    const interrupted = await send(`/studio/v1/runs/${runId}`);
    await send(`/studio/v1/runs/${runId}/continue`, { checkpointId: interrupted.lastCheckpointId }, true);
    expect(await agreeWithin(page, threadId, runId, (now) => now.toolWaiting)).toBeLessThanOrEqual(AGREE_MS);
    expect(writes().filter((line) => line.includes("elsewhere-4.txt")), "no write before the decision").toHaveLength(0);
    await send(`/studio/v1/interrupts/${encodeURIComponent((await pendingTool(runId))!.id)}/resolve`, { decision: "approve" });
    expect(await agreeWithin(page, threadId, runId, (now) => now.run === "succeeded")).toBeLessThanOrEqual(AGREE_MS);
    expect(writes().filter((line) => line.includes("elsewhere-4.txt"))).toHaveLength(1);
    await cleanPages();
  }, 180_000);
});
