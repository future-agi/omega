// W4: hot reload and drift on Omega Studio's page, end to end, in Chromium, Firefox and WebKit (Playwright
// 1.60.0) against the BUILT `omega dev` and its real worker, on a copy of the Studio fixture project. The only
// fake is the model: `router` uses a function model (deterministic) that answers {"route":"fast"} after 1.5 s.
// Editing router.ts while the page is open reloads only the worker: the page says "Code reloaded", the thread
// and its run stay, and the run bar says the run ran on an older graph; renaming `fast` makes the steps that
// relied on it say they can't be forked. A page opened after a reload says nothing about it; a worker that keeps
// exiting is named as that. Every non-loopback request is aborted and recorded (there must be none).

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { calmViolations, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

const edit = (file: string, from: string | RegExp, to: string) => {
  const source = readFileSync(file, "utf8");
  const next = source.replace(from, to);
  expect(next).not.toBe(source);
  writeFileSync(file, next);
};

describe.each(e2eEngines())("W4 reload and drift in %s (built omega dev; router uses a function model (deterministic))", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`reload-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    // Before any await: a teardown that outlives its hook timeout keeps running, and must never reach the next engine's server.
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  /**
   * Opens step `index` (0-based) by its link (`step=<n>&tab=state`: the step strip is gone, STUDIO-10X §12.3, and the
   * step panel is reached from a link until the inspector, S2) and returns its forkability chip once the drift is read.
   */
  async function chipAt(page: Page, index: number): Promise<{ forkable: string | null; text: string }> {
    await page.evaluate((step) => {
      const [path, query = ""] = window.location.hash.split("?");
      const params = new URLSearchParams(query);
      params.set("step", String(step)); params.set("tab", "state"); params.delete("node");
      window.location.hash = `${path}?${params.toString()}`;
    }, index + 1);
    await page.waitForFunction((step) => new RegExp(`^After step ${step}( |$)`).test(document.querySelector('[data-testid="step-panel"] [data-testid="step-headline"]')?.textContent ?? ""),
      index + 1, { timeout: 10_000 });
    const chip = page.locator('[data-testid="forkability"]');
    await chip.waitFor({ timeout: 10_000 });
    return { forkable: await chip.getAttribute("data-forkable"), text: (await chip.innerText()).replace(/\s+/g, " ").trim() };
  }

  it("an edit reloads only the worker: 'Code reloaded', the thread and run stay, the run bar says it ran on an older graph; " +
    "after renaming fast, the steps that relied on it say Can't fork: node fast no longer exists", async () => {
    const thread = await dev.api("/studio/v1/threads", { entryId: "router", name: "Reload me" });
    const run = await dev.api(`/studio/v1/threads/${thread.id}/runs`, { input: { question: "Which lane?" } });
    expect(run.status).toBe("succeeded");
    const firstWorker = (await dev.api("/studio/v1/info")).worker.pid;
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    // The threads rail is closed by default (the story and the map share the screen); these checks read its rows.
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(`${dev.link}`);
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "succeeded");
    await page.waitForSelector(S.node("fast"));
    expect(await page.locator('[data-testid="older-graph"]').count()).toBe(0);
    expect(await calmViolations(page)).toEqual([]);

    // Save a change to router.ts while the page is open.
    const routerFile = path.join(ws.project, "entries", "router.ts");
    edit(routerFile, 'decisionStep("fast", { label: "Fast lane" })', 'decisionStep("fast", { label: "Express lane" })');
    // What the reload did is one quiet line in the story's flow (never a box over the composer).
    await page.waitForSelector('[data-testid="reload-line"]', { timeout: 30_000 });
    expect(await page.locator('[data-testid="reload-line"]').innerText()).toBe("Code reloaded");
    const note = page.locator('[data-testid="older-graph"]');
    await note.waitFor({ timeout: 15_000 });
    expect(await note.innerText()).toBe("Ran on an older graph · 1 node changed");
    const drift = await dev.api(`/studio/v1/runs/${run.id}/drift`);
    expect(await note.innerText()).toBe(drift.label);
    await note.click();
    expect((await page.locator('[data-testid="older-graph-nodes"]').innerText()).trim()).toBe("Changed: fast");
    // The thread, its run and the parent process are the same.
    expect(new URL(page.url()).hash).toContain(`/t/${encodeURIComponent(thread.id)}`);
    expect(await page.locator(S.threadRow).filter({ hasText: "Reload me" }).count()).toBe(1);
    expect((await dev.api(`/studio/v1/threads/${thread.id}`))).toMatchObject({ id: thread.id, runCount: 1, lastRunId: run.id });
    const worker = (await dev.api("/studio/v1/info")).worker;
    expect(worker.pid).not.toBe(firstWorker);
    expect(dev.child.exitCode).toBeNull();
    expect(await chipAt(page, 0)).toEqual({ forkable: "warn", text: "Code changed since this run · 1 node: fast" });
    expect(await calmViolations(page)).toEqual([]);

    // Rename fast to fast2: the steps that relied on fast can no longer be forked.
    edit(routerFile, /"fast"/g, '"fast2"');
    await page.waitForFunction(() => document.querySelector('[data-testid="older-graph"]')?.textContent === "Ran on an older graph · 4 nodes changed",
      null, { timeout: 30_000 });
    // The canvas shows the graph declared now.
    await page.waitForSelector(S.node("fast2"), { timeout: 15_000 });
    expect(await page.locator(S.node("fast")).count()).toBe(0);
    const renamed = await dev.api(`/studio/v1/runs/${run.id}/drift`);
    const steps = (await dev.api(`/studio/v1/runs/${run.id}`)).checkpoints.filter((checkpoint: any) => checkpoint.phase !== "finished");
    expect(await page.locator('[data-testid="step-dot"]').count(), "no step strip (§12.3)").toBe(0);
    for (const [index, checkpoint] of steps.entries()) {
      const expected = renamed.checkpoints.find((item: any) => item.checkpointId === checkpoint.id);
      const chip = await chipAt(page, index);
      if (expected.forkable === "blocked") expect(chip).toEqual({ forkable: "blocked", text: "Can't fork: node fast no longer exists" });
      else expect(chip).toEqual({ forkable: "warn", text: `${expected.reason}: ${expected.nodes.join(", ")}` });
    }
    expect(renamed.checkpoints.filter((item: any) => item.forkable === "blocked").length).toBeGreaterThanOrEqual(2);
    expect(await calmViolations(page)).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    // After the checks: a screenshot hides the caret with a style element of its own.
    await page.screenshot({ path: path.join(artifactsDir(), `w4-drift-${engine}.png`), caret: "initial" });
    await watched.context.close();
  }, 120_000);

  it("the worker killed during guarded's answer: the run shows Interrupted with Continue, and Continue finishes it in the next worker", async () => {
    // A background run (202 at its first event), so the page opens it while answer runs.
    const response = await fetch(`${dev.url}/studio/v1/runs`, {
      method: "POST", body: JSON.stringify({ entry: "guarded", input: "Where is order A-1001?" }),
      headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json", prefer: "respond-async" }
    });
    expect(response.status).toBe(202);
    const run = await response.json() as { id: string };
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    // The threads rail is closed by default (the story and the map share the screen); these checks read its rows.
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(`${dev.link}`);
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((hash) => { window.location.hash = hash; }, `#/e/guarded?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "running");
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${run.id}`)).checkpoints.length, { timeout: 15_000 }).toBeGreaterThan(0);
    const killed = (await dev.api("/studio/v1/info")).worker.pid;
    process.kill(killed, "SIGKILL");
    await waitForRunStatus(page, "interrupted");
    expect(await page.locator(S.runAction).innerText()).toBe("Continue");
    expect(await calmViolations(page)).toEqual([]);
    await expect.poll(async () => {
      const worker = (await dev.api("/studio/v1/info")).worker;
      return worker.state === "ready" && worker.pid !== killed;
    }, { timeout: 15_000 }).toBe(true);
    const next = (await dev.api("/studio/v1/info")).worker.pid;
    await page.locator(S.runAction).click();
    await page.getByTestId("continue-again-confirm").click(); // the step that was at work runs again (run/ContinueAgain.tsx)
    await waitForRunStatus(page, "succeeded");
    const done = await dev.api(`/studio/v1/runs/${run.id}`);
    expect(done.steps.find((step: any) => step.nodeId === "lookup").output.content.servedByPid).toBe(next);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 120_000);

  it("a conversation opened after a file reload never says 'Code reloaded' (it only replayed that reload); a save while it watches does, once", async () => {
    const routerFile = path.join(ws.project, "entries", "router.ts");
    const before = (await dev.api("/studio/v1/info")).worker.generation;
    writeFileSync(routerFile, `${readFileSync(routerFile, "utf8")}\n// saved before the page opened\n`);
    await expect.poll(async () => {
      const worker = (await dev.api("/studio/v1/info")).worker;
      return worker.state === "ready" && worker.generation > before;
    }, { timeout: 30_000 }).toBe(true);
    const watched = await watchedContext(browser);
    await recordToasts(watched.context);
    const page = await watched.context.newPage();
    // The threads rail is closed by default (the story and the map share the screen); these checks read its rows.
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    const stream = page.waitForResponse((response) => response.url().includes("/studio/v1/dev/stream"));
    // Straight to a conversation (the story is where a reload is said), as a bookmark opens it.
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(() => { window.location.hash = "#/e/router"; });
    await page.waitForSelector('[data-testid="story"]');
    expect((await stream).status()).toBe(200);
    // The verifier saw the replayed reload notice about 0.6 s after the page opened; watch well past that.
    await page.waitForTimeout(2_500);
    expect(await toastsSeen(page)).toEqual([]);
    // The positive control: the same page, still watching, says it for a save made now.
    writeFileSync(routerFile, `${readFileSync(routerFile, "utf8")}// saved while the page watched\n`);
    await page.waitForSelector('[data-testid="reload-line"]', { timeout: 30_000 });
    expect(await toastsSeen(page)).toEqual(["Code reloaded"]);
    expect(await calmViolations(page)).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 120_000);

  it("a worker that keeps exiting: the page says so (not that the project didn't load), and saving a file starts it again", async () => {
    const watched = await watchedContext(browser);
    const page = await watched.context.newPage();
    // The threads rail is closed by default (the story and the map share the screen); these checks read its rows.
    await page.addInitScript(() => { try { localStorage.setItem("omega-studio-threads-rail", "open"); } catch { /* per viewer */ } });
    await page.goto(`${dev.link}`);
    await page.waitForSelector(S.entriesHome);
    // Kill each new worker until Studio stops starting them (3 exits within 30 s; the kill test's may count).
    for (let kills = 0; kills < 3; kills += 1) {
      const worker = (await dev.api("/studio/v1/info")).worker;
      if (worker.state === "failed") break;
      process.kill(worker.pid, "SIGKILL");
      await expect.poll(async () => {
        const next = (await dev.api("/studio/v1/info")).worker;
        return next.state === "failed" || (next.state === "ready" && next.pid !== worker.pid);
      }, { timeout: 15_000 }).toBe(true);
    }
    expect((await dev.api("/studio/v1/info")).worker).toMatchObject({ state: "failed", failure: "crashes", pid: null });
    const problem = page.locator('[data-testid="dev-problem"]');
    await problem.waitFor({ timeout: 15_000 });
    expect(await problem.innerText()).toBe("The worker kept exiting, so Studio stopped restarting it. Save a file to start it again.");
    expect(dev.stdout()).toContain("Studio's worker is not running: the worker exited on its own 3 times within 30 s");
    expect(dev.stdout()).not.toContain("could not load the project");
    expect(await calmViolations(page)).toEqual([]);
    // What the page says to do works: a save starts a worker again and the line goes away.
    const routerFile = path.join(ws.project, "entries", "router.ts");
    writeFileSync(routerFile, `${readFileSync(routerFile, "utf8")}// saved after the crash loop\n`);
    await expect.poll(async () => (await dev.api("/studio/v1/info")).worker.state, { timeout: 30_000 }).toBe("ready");
    expect((await dev.api("/studio/v1/info")).worker).toMatchObject({ state: "ready", failure: null, problem: null });
    await problem.waitFor({ state: "detached", timeout: 15_000 });
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 120_000);
});

/** Records the text of every "Code reloaded" line the context's pages show, from their first paint. */
async function recordToasts(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const seen: string[] = [];
    const elements = new WeakSet<Element>();
    (window as unknown as { __devToasts: string[] }).__devToasts = seen;
    new MutationObserver(() => {
      for (const toast of document.querySelectorAll('[data-testid="reload-line"]')) {
        if (!elements.has(toast)) { elements.add(toast); seen.push(toast.textContent ?? ""); }
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
}

const toastsSeen = (page: Page): Promise<string[]> => page.evaluate(() => [...(window as unknown as { __devToasts: string[] }).__devToasts]);
