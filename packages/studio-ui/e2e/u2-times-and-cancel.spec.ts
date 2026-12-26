// U2 (STUDIO-10X S1), fix round 7: what the independent verification s1-u2-verify6 found, end to end, in Chromium,
// Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG
// (harness.ts). Scripted: the fixture's keyless function models (deterministic). Every non-loopback request, CSP
// violation and page error fails.
//
//   worker cut   slow-steps: the worker running the code is killed during Step2, and Continue finishes the turn. The run's
//                totals hold two Step2 attempts (the cut one never ended); Step2's row and its map card say the time of
//                the one that finished, with no click on the map (verify6 saw "Step2 0.0 s", the cut attempt's figure)
//   save cut     support-tools: a save while write_file waits interrupts the turn; Continue, Approve. The withdrawn question
//                is a row ("Withdrawn"), the wait rows add up to the turn's "waiting for you", Assist's row is the attempt
//                that finished, and the group line's time, the time waiting and the time stopped add up to the run line's
//   ⌘.           ⌘. (Ctrl+. elsewhere) cancels a running turn as its Stop button says: with the cursor in the ask box,
//                and from the page the moment the turn shows Running (verify6: dead in the box, dropped 4 of 19 from the page);
//                on a turn paused before a step it is the pause bar's Stop, and the pause it stopped at is a row ("Paused")
//   held cancel  a cancel whose answer has not come yet (a busy omega dev) never holds a Run pressed in another
//                conversation: that turn runs at once, and the cancel's late answer leaves it alone

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S, typeJson } from "../src/testing/page-objects.js";
import { workedMs } from "../src/story/StepsGroup.js";
import { seconds, timeWords } from "../src/story/run-line.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { evidenceDir, pageSeen, shoot } from "./u2-support.js";
import { mapCards } from "./u3-map.js";

interface StepTotal { readonly nodeId: string; readonly occurrence: number; readonly status: string; readonly endedAt: string | null; readonly agentMs: number | null; readonly humanWaitMs: number }
interface Totals { readonly wallMs: number; readonly agentMs: number; readonly humanWaitMs: number; readonly idleMs: number; readonly steps: readonly StepTotal[] }
interface Row { readonly kind: string; readonly node: string; readonly status: string; readonly decision: string | null; readonly title: string; readonly time: string }

describe.each(e2eEngines())("U2 times after a Continue add up, and ⌘. cancels, in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const measured: Record<string, unknown> = {};

  beforeAll(async () => {
    ws = await workspace(`u2-times-${engine}`);
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: path.join(ws.dir, "outbox") });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    writeFileSync(path.join(evidenceDir(), `u2-times-${engine}.json`), `${JSON.stringify(measured, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hash: string): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, hash);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
  const totalsOf = (runId: string) => dev.api<Totals>(`/studio/v1/runs/${encodeURIComponent(runId)}/totals`);
  /** The step that finished of each node, as the run's record keeps it: an attempt that never ended and ran again is not one. */
  const finished = (totals: Totals, nodeId: string) => totals.steps.filter((step) => step.nodeId === nodeId && step.endedAt !== null);

  /** The turn's step rows as shown, its group opened. */
  async function rowsOf(page: Page, runId: string): Promise<Row[]> {
    const turn = page.locator(`[data-testid="turn"][data-run-id="${runId}"]`);
    if (await turn.locator('[data-testid="steps-group"]').getAttribute("data-open") !== "true") await turn.locator('[data-testid="steps-toggle"]').click();
    return turn.locator('[data-testid="step-row"]').evaluateAll((items) => items.map((item) => ({
      kind: item.getAttribute("data-kind") ?? "", node: item.getAttribute("data-step-node") ?? "", status: item.getAttribute("data-status") ?? "",
      decision: item.getAttribute("data-decision"), title: item.querySelector(".step-title")?.textContent ?? "", time: item.querySelector(".step-time")?.textContent ?? ""
    })));
  }

  /** Kills the processes omega dev started (the worker that runs the project's code). */
  function killWorker(): string[] {
    const children = execFileSync("pgrep", ["-P", String(dev.child.pid)]).toString().trim().split(/\s+/).filter(Boolean);
    for (const pid of children) process.kill(Number(pid), "SIGKILL");
    return children;
  }

  it("a worker cut during Step2, then Continue: Step2's row and its map card say the time of the attempt that finished", async () => {
    const { watched, page } = await openPage("#/e/slow-steps");
    await typeJson(page, '{"note":"cut me"}');
    await page.locator(S.runSubmit).click();
    // Step2 under way, as the server records it (its start in the run's events; the run's totals give it a row with no
    // end). Not read from the page: in WebKit the run stream's small frame that says Step2 started can reach the page
    // only with the next data (probes/stream-chunks-webkit.txt), so the row may say Running only as Step2 ends.
    await page.waitForFunction(() => new URLSearchParams(window.location.hash.split("?")[1] ?? "").get("run") !== null);
    const runId = runIdOf(page);
    const started = Date.now();
    for (;;) {
      const now = await totalsOf(runId);
      if (now.steps.some((step) => step.nodeId === "step2" && step.endedAt === null)) break;
      if (now.steps.some((step) => step.nodeId === "step2") || Date.now() - started > 60_000) throw new Error(`Step2 was not seen under way: ${JSON.stringify(now.steps)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(killWorker().length, "omega dev runs the project's code in a worker").toBeGreaterThan(0);
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="interrupted"]`, { timeout: 30_000 })
      .catch(async (error: unknown) => { throw new Error(`the turn was not interrupted: ${await pageSeen(page, watched)}`, { cause: error }); });
    // Cut short, how long Step2 ran is not known: once the turn's numbers are in, its row shows no time (never "0.0 s").
    const turn = page.locator(`[data-testid="turn"][data-run-id="${runId}"]`);
    await expect.poll(() => turn.locator('[data-testid="run-line"]').innerText(), { timeout: 10_000 }).toMatch(/\d s/);
    expect((await rowsOf(page, runId)).find((row) => row.kind === "step" && row.node === "step2")).toMatchObject({ status: "interrupted", time: "" });
    // The map's card says the same: Interrupted, with no time.
    await expect.poll(async () => (await mapCards(page)).step2?.status ?? null, { timeout: 10_000 }).toBe("interrupted");
    expect((await mapCards(page)).step2?.time ?? null, "Step2's card time while interrupted").toBeNull();
    expect((await mapCards(page)).step1?.time ?? null, "Step1 finished: its card keeps its time").not.toBeNull();
    await page.locator('.composer [data-testid="run-action"]').click();
    await page.getByTestId("continue-again-confirm").click(); // the step that was at work runs again (run/ContinueAgain.tsx)
    await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="succeeded"]`, { timeout: 30_000 });
    const totals = await totalsOf(runId);
    // The scenario holds: the totals have the cut attempt (it never ended) and the one Continue ran.
    const attempts = totals.steps.filter((step) => step.nodeId === "step2");
    expect(attempts.map((step) => step.endedAt === null), "Step2's attempts: the cut one never ended").toEqual([true, false]);
    const want = { step1: seconds(finished(totals, "step1")[0]!.agentMs!), step2: seconds(finished(totals, "step2")[0]!.agentMs!) };
    expect(want.step2, "the attempt that finished took time").not.toBe("0.0 s");
    // The story's rows (the page reads the totals after the record: read until they agree).
    await expect.poll(async () => Object.fromEntries((await rowsOf(page, runId)).filter((row) => row.kind === "step").map((row) => [row.node, row.time])),
      { timeout: 10_000 }).toEqual(want);
    // The map's cards, at rest, with no click.
    await expect.poll(async () => { const cards = await mapCards(page); return { step1: cards.step1?.time ?? null, step2: cards.step2?.time ?? null }; },
      { timeout: 10_000 }).toEqual(want);
    measured.workerCut = { want, attempts: attempts.map((step) => `${step.status}:${step.agentMs}`), rows: await rowsOf(page, runId) };
    await shoot(page, engine, "times-after-worker-cut", watched);
    await finish(watched);
  }, 180_000);

  it("a save while write_file waits, Continue, Approve: the withdrawn question is a row, and every part adds up to the run line", async () => {
    const { watched, page } = await openPage("#/e/support-tools");
    await page.locator(S.field("/note")).fill("Save while this waits.");
    await page.locator(S.field("/file")).fill("times.txt");
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"][data-kind="tool"]').waitFor({ timeout: 30_000 });
    const runId = runIdOf(page);
    const file = path.join(ws.project, "entries", "support-tools.ts");
    const source = readFileSync(file, "utf8");
    try {
      writeFileSync(file, `${source}\n// saved while write_file waits ${Date.now()}\n`);
      await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="interrupted"]`, { timeout: 45_000 });
      await page.locator('.composer [data-testid="run-action"]').click();
      await page.getByTestId("continue-again-confirm").click(); // the step that was at work runs again (run/ContinueAgain.tsx)
      await page.locator('[data-testid="decision"][data-kind="tool"]').waitFor({ timeout: 30_000 });
      // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
      await page.locator('[data-testid="decision"]').last().locator('[data-testid="decision-approve"]').focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="succeeded"]`, { timeout: 30_000 });
    } finally {
      writeFileSync(file, source);
    }
    const totals = await totalsOf(runId);
    const asks = (await dev.api<{ interrupts: Array<{ id: string; status: string; createdAt: string; updatedAt: string; resolution: { resolvedAt: string } | null }> }>(
      `/studio/v1/interrupts?status=all&runId=${encodeURIComponent(runId)}`)).interrupts.filter((item) => item.status !== "pending");
    const spans = asks.map((item) => Date.parse(item.resolution?.resolvedAt ?? item.updatedAt) - Date.parse(item.createdAt));
    // The scenario holds: one question withdrawn when the turn stopped, one approved, and the cut Assist attempt.
    expect(asks.map((item) => item.status).sort()).toEqual(["resolved", "withdrawn"]);
    expect(totals.steps.filter((step) => step.nodeId === "assist").map((step) => step.endedAt === null)).toEqual([true, false]);
    // Every wait a person was asked is in the run's time waiting for you, and each is a row.
    expect(Math.abs(spans.reduce((sum, ms) => sum + ms, 0) - totals.humanWaitMs), "the questions' spans are the turn's waiting time").toBeLessThanOrEqual(5);
    const assist = seconds(finished(totals, "assist")[0]!.agentMs!);
    await expect.poll(async () => (await rowsOf(page, runId)).map((row) => `${row.kind}:${row.decision ?? row.status}:${row.kind === "step" && row.node !== "assist" ? "" : row.time}`), { timeout: 10_000 })
      .toEqual([`wait:withdrawn:${seconds(spans[asks.findIndex((item) => item.status === "withdrawn")]!)}`,
        `wait:approve:${seconds(spans[asks.findIndex((item) => item.status === "resolved")]!)}`, `step:done:${assist}`, "step:done:", "step:done:"]);
    const rows = await rowsOf(page, runId);
    expect(rows[0]!.title).toBe("Withdrawn");
    // The group line's time, the time waiting and the time stopped add up to the run line's total.
    const turn = page.locator(`[data-testid="turn"][data-run-id="${runId}"]`);
    const group = await turn.locator('[data-testid="steps-toggle"] .steps-line').innerText();
    // The line counts the turn's steps as the map does: its input and answer steps too.
    expect(group).toBe(`Support tools worked on it · 5 steps · ${seconds(workedMs(totals))}`);
    expect(await turn.locator('[data-testid="steps-wait"]').innerText()).toBe(`${seconds(totals.humanWaitMs)} waiting for you`);
    expect(workedMs(totals) + totals.humanWaitMs + (totals.idleMs >= 100 ? totals.idleMs : 0)).toBe(totals.wallMs);
    expect(await turn.locator('[data-testid="run-line"]').innerText()).toContain(timeWords(totals));
    measured.saveCut = { rows, group, spans, totals: { wallMs: totals.wallMs, agentMs: totals.agentMs, humanWaitMs: totals.humanWaitMs, idleMs: totals.idleMs } };
    await shoot(page, engine, "times-after-save-cut", watched);
    await page.locator('[data-testid="reload-line"]').waitFor({ timeout: 30_000 }).catch(() => undefined);
    await finish(watched);
  }, 240_000);

  // A busy omega dev answers a cancel once the attempt has ended, after the change stream has said Cancelled (a Firefox
  // full suite met it: the next conversation's Run did nothing at all, so its turn never ran). Here the cancel's answer
  // is held until the next conversation's turn runs; the old page sent nothing until the answer came.
  it("a cancel whose answer has not come yet never holds a Run pressed in another conversation", async () => {
    const { watched, page } = await openPage("#/e/slow-steps");
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let answered = false;
    await page.route("**/studio/v1/runs/*/cancel*", async (route) => {
      const response = await route.fetch();
      await held;
      answered = true;
      await route.fulfill({ response });
    });
    try {
      await typeJson(page, '{"note":"cancel, then another conversation"}');
      await page.locator(S.runSubmit).click();
      await page.waitForSelector('[data-testid="turn"][data-status="running"]', { timeout: 15_000 });
      const cancelled = runIdOf(page);
      await page.locator('.composer [data-testid="run-action"]', { hasText: "Stop" }).click();
      await expect.poll(async () => (await dev.api<{ status: string }>(`/studio/v1/runs/${encodeURIComponent(cancelled)}`)).status, { timeout: 10_000 }).toBe("cancelled");
      await page.waitForSelector(`[data-testid="turn"][data-run-id="${cancelled}"][data-status="cancelled"]`, { timeout: 10_000 });
      // A new conversation, while the cancel's answer is still held.
      await page.evaluate(() => { window.location.hash = "#/e/slow-steps"; });
      await page.waitForFunction(() => window.location.hash.startsWith("#/e/slow-steps") && document.querySelector('[data-testid="turn"]') === null);
      expect(await page.locator(S.runSubmit).getAttribute("aria-busy"), "another conversation's Run is not busy with the cancel").toBe("false");
      await typeJson(page, '{"note":"the next conversation"}');
      await page.locator(S.runSubmit).click();
      await page.waitForSelector('[data-testid="turn"][data-status="running"]', { timeout: 15_000 });
      expect(runIdOf(page)).not.toBe(cancelled);
      expect(answered, "the cancel's answer was still held").toBe(false);
    } finally { release(); }
    // Its answer, once it comes, says the cancelled run: the turn shown keeps running and then finishes.
    await page.waitForSelector('[data-testid="turn"][data-status="succeeded"]', { timeout: 30_000 });
    await finish(watched);
  }, 120_000);

  it("⌘. cancels a running turn as its Stop button says (from the ask box, and from the page the moment it shows Running), and stops a paused one", async () => {
    const { watched, page } = await openPage("#/e/slow-steps");
    const seen: Array<{ where: string; status: string }> = [];
    for (const [round, where] of (["box", "page", "page", "page"] as const).entries()) {
      if (round > 0) {
        await page.evaluate(() => { window.location.hash = "#/e/slow-steps"; });
        await page.waitForFunction(() => window.location.hash.startsWith("#/e/slow-steps") && document.querySelector('[data-testid="turn"]') === null);
      }
      await typeJson(page, `{"note":"cancel ${round}"}`);
      await page.locator(S.runSubmit).click();
      await page.waitForSelector('[data-testid="turn"][data-status="running"]', { timeout: 15_000 });
      await page.locator('.composer [data-testid="run-action"]', { hasText: "Stop" }).waitFor();
      const runId = runIdOf(page);
      if (where === "box") await page.locator(S.runInput).focus();
      else await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
      expect(await page.evaluate(() => document.activeElement?.tagName.toLowerCase()), where).toBe(where === "box" ? "textarea" : "body");
      await page.keyboard.press("ControlOrMeta+Period");
      await expect.poll(async () => (await dev.api<{ status: string }>(`/studio/v1/runs/${encodeURIComponent(runId)}`)).status,
        { timeout: 10_000, message: `round ${round}, ⌘. from the ${where}` }).toBe("cancelled");
      await page.waitForSelector(`[data-testid="turn"][data-run-id="${runId}"][data-status="cancelled"]`, { timeout: 10_000 });
      seen.push({ where, status: "cancelled" });
    }
    // Paused before a step, the pause bar's Stop (⌘.) stops the turn; the pause it stopped at is a row, "Paused".
    await page.evaluate(() => { window.location.hash = "#/e/review-gate"; });
    await page.waitForFunction(() => window.location.hash.startsWith("#/e/review-gate") && document.querySelector('[data-testid="turn"]') === null);
    await page.locator(S.runSubmit).click();
    await page.locator('[data-testid="decision"]').last().waitFor({ timeout: 30_000 });
    await page.locator('[data-testid="decision-approve"]').last().click();
    await page.waitForSelector('[data-testid="turn"][data-turn="1"][data-status="succeeded"]', { timeout: 30_000 });
    const threadId = /#\/t\/([^?]+)/.exec(page.url())?.[1];
    expect(threadId, "the conversation's address").toBeDefined();
    const paused = await fetch(`${dev.url}/studio/v1/threads/${encodeURIComponent(threadId!)}/runs`, {
      method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json", prefer: "respond-async" },
      body: JSON.stringify({ input: { question: "Stop here" }, breakpoints: { before: ["review"] } })
    }).then((response) => response.json() as Promise<{ id: string }>);
    await page.waitForSelector('[data-testid="turn"][data-turn="2"][data-status="paused"]', { timeout: 30_000 });
    await page.locator('[data-testid="run-stop"]').waitFor();
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
    await page.keyboard.press("ControlOrMeta+Period");
    await expect.poll(async () => (await dev.api<{ status: string }>(`/studio/v1/runs/${encodeURIComponent(paused.id)}`)).status,
      { timeout: 10_000, message: "⌘. on the pause bar" }).toBe("cancelled");
    await page.waitForSelector(`[data-testid="turn"][data-turn="2"][data-status="cancelled"]`, { timeout: 10_000 });
    seen.push({ where: "pause bar", status: "cancelled" });
    const pausedRows = await rowsOf(page, paused.id);
    const pause = pausedRows.find((row) => row.kind === "wait" && row.title === "Paused");
    expect(pause, `a row for the pause the turn stopped at: ${JSON.stringify(pausedRows)}`).toBeDefined();
    expect(pause!.time, "the pause's time").toMatch(/^\d+\.\d s$/);
    // Only its Input step finished before the pause: the group's line counts it, as the map does, and no other. Its time is the
    // stopped run's totals, read once the page has read the run as cancelled; the status word can come first (from the change
    // stream), so the line is waited for, never read once.
    await expect.poll(() => page.locator(`[data-testid="turn"][data-run-id="${paused.id}"] [data-testid="steps-toggle"]`).innerText(),
      { timeout: 10_000, message: "the stopped turn's group line, with its time" }).toMatch(/^Review gate started 1 step · 1 finished · /);
    measured.cancelKey = seen;
    measured.pausedRows = pausedRows;
    await shoot(page, engine, "stopped-while-paused", watched);
    await finish(watched);
  }, 240_000);
});
