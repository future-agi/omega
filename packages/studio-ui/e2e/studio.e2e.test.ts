// Omega Studio's page, end to end, in Chromium, Firefox and WebKit (Playwright 1.60.0) against the BUILT
// `omega dev` on a copy of the Studio fixture project. The only fake is the model: the fixture's `router`
// entry uses a function model (deterministic) that answers {"route":"fast"} after 1.5 s, so a live run is
// observable. Every non-loopback request is aborted and recorded (there must be none), every CSP violation
// the page reports is recorded (there must be none), and so is every uncaught page error.

import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import {
  calmViolations, fillRawInput, nodeStatuses, openEntry, runStatus, startRun, STUDIO_SELECTORS as S, takenEdgeIds, waitForGate, waitForRunStatus
} from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, settledLook, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const QUESTION = { question: "Which lane?" };

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const sorted = (ids: readonly string[]) => [...ids].sort();

function expectClean(watched: WatchedContext): void {
  expect(watched.elsewhere, "non-loopback requests").toEqual([]);
  expect(watched.violations, "CSP violations").toEqual([]);
  expect(watched.errors, "page errors").toEqual([]);
}

async function axeSerious(page: Page): Promise<string[]> {
  await settledLook(page);
  await page.evaluate(AXE);
  return page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
    const result = await axe.run(document, { resultTypes: ["violations"] });
    return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
      .map((item) => `${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
  });
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await page.evaluate(() => document.documentElement.dataset.theme ?? "");
    if (before === theme) return;
    await page.locator(S.themeToggle).click();
    await page.waitForFunction((prev) => (document.documentElement.dataset.theme ?? "") !== prev, before);
  }
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe(theme);
}

/** Samples route's and fast's statuses and the run's status every 25 ms, on the page's own clock. */
async function startSampler(page: Page): Promise<void> {
  await page.evaluate(() => {
    const samples: Array<[number, string | null, string | null, string | null]> = [];
    const started = performance.now();
    const status = (id: string) => document.querySelector(`[data-node-id="${id}"]`)?.getAttribute("data-status") ?? null;
    const tick = () => samples.push([performance.now() - started, status("route"), status("fast"),
      document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") ?? null]);
    (window as unknown as Record<string, unknown>).__studioSamples = samples;
    (window as unknown as Record<string, unknown>).__studioSampler = setInterval(tick, 25);
    tick();
  });
}

async function stopSampler(page: Page): Promise<Array<[number, string | null, string | null, string | null]>> {
  return page.evaluate(() => {
    clearInterval((window as unknown as { __studioSampler: number }).__studioSampler);
    return (window as unknown as { __studioSamples: Array<[number, string | null, string | null, string | null]> }).__studioSamples;
  });
}

describe.each(e2eEngines())("Omega Studio page in %s (built omega dev; router uses a function model (deterministic))", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(engine);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    // Before any await: a teardown that outlives its hook timeout keeps running, and must never reach the next engine's server.
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function openPage(options: Parameters<typeof watchedContext>[1] = {}): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, options);
    const page = await watched.context.newPage();
    return { watched, page };
  }

  it("takes the key out of the address bar, sends it only as a header, and opens on a calm shell", async () => {
    const { watched, page } = await openPage();
    await page.goto(dev.link);
    // Home is on screen while it reads the agents too (data-state="loading"); the cards are counted once it has read them.
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    expect(page.url()).toBe(`${dev.url}/`);
    expect(await page.evaluate(() => window.location.hash)).toBe("");
    // Lane U1's shell: the brand is "Studio", and Home has a card (its name is the entry row) for each agent that runs here;
    // the rest are under Needs attention.
    expect((await page.locator('[data-testid="brand"]').textContent())?.replace(/\s+/g, " ").trim()).toBe("Studio");
    const listed = (await dev.api("/studio/v1/entries")).entries as Array<{ id: string; runnable: boolean; loadError: unknown }>;
    expect(await page.locator('[data-testid="entry-row"]').count()).toBe(listed.filter((entry) => entry.loadError === null && entry.runnable).length);
    expect(await calmViolations(page)).toEqual([]);
    await openEntry(page, "router");
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 5);
    expect(await page.locator(S.flowNode).count()).toBe(5);
    expect(await calmViolations(page)).toEqual([]);
    const api = watched.requests.filter((item) => new URL(item.url).pathname.startsWith("/studio/v1/"));
    expect(api.length).toBeGreaterThan(2);
    expect(api.every((item) => item.authorization === `Bearer ${dev.token}`)).toBe(true);
    expect(watched.requests.some((item) => item.url.includes(dev.token))).toBe(false);
    expect(await page.evaluate(() => JSON.stringify(window.localStorage))).not.toContain(dev.token);
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("fake-detector: route is Running for at least 1 s while fast is Not run, then the run completes; the story's step rows are the server's steps; taken edges are the step's matchedEdgeIds",
    async () => {
      const { watched, page } = await openPage();
      await page.goto(dev.link);
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await openEntry(page, "router");
      await startSampler(page);
      await startRun(page, QUESTION);
      await page.waitForSelector('[data-node-id="route"][data-status="running"]');
      expect(await calmViolations(page)).toEqual([]);
      // The running node's soft pulse (it stops under prefers-reduced-motion; see the reduced-motion test).
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-node-id="route"]')!).animationName)).toBe("pulse");
      expect(await page.locator(S.runAction).textContent()).toContain("Stop");
      expect(await page.locator(S.runAction).getAttribute("data-variant")).toBe("secondary");
      await waitForRunStatus(page, "succeeded");
      const beforeSamples = await page.evaluate(() => (window as unknown as { __studioSamples?: unknown[] }).__studioSamples?.length ?? 0);
      await page.waitForFunction(
        (want) => ((window as unknown as { __studioSamples?: unknown[] }).__studioSamples?.length ?? 0) >= want,
        beforeSamples + 6,
        { timeout: 1_000 }
      );
      const samples = await stopSampler(page);
      const live = samples.filter(([, route, fast, run]) => route === "running" && fast === "not-run" && run === "running");
      expect(live.length).toBeGreaterThan(0);
      expect(live.at(-1)![0] - live[0]![0]).toBeGreaterThanOrEqual(1000);
      const firstDone = samples.findIndex(([, route]) => route === "done");
      expect(firstDone).toBeGreaterThan(samples.indexOf(live.at(-1)!));
      expect(samples.at(-1)!.slice(1)).toEqual(["done", "done", "succeeded"]);

      const runId = runIdOf(page);
      const view = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      const steps = view.checkpoints.filter((checkpoint: { phase: string }) => checkpoint.phase !== "finished");
      expect(steps).toHaveLength(4);
      // The story's step rows are the steps (the step strip is gone, STUDIO-10X §12.3): one row per step the server ran,
      // the input and the answer not among them.
      const ran = (view.steps as Array<{ nodeId: string; kind: string }>).filter((step) => step.kind !== "input" && step.kind !== "output").map((step) => step.nodeId);
      expect(ran).toEqual(["route", "fast"]);
      await page.locator('[data-testid="steps-toggle"]').last().click();
      // Each read waits for its answer: the map draws its edges again after every change of the run it shows (and once
      // more when the first message moves the page to its conversation's link), so one read can land between drawings.
      await expect.poll(() => page.locator('[data-testid="step-row"][data-kind="step"]').evaluateAll((rows) => rows.map((row) => row.getAttribute("data-step-node"))),
        { timeout: 10_000 }).toEqual(ran);
      await expect.poll(() => takenEdgeIds(page), { timeout: 10_000 }).toEqual(sorted(steps[3].matchedEdgeIds));
      // A link to step 2 shows the map as it was then; without the step it is the latest again.
      await page.evaluate(({ id }) => { window.location.hash = `#/e/router?run=${encodeURIComponent(id)}&step=2`; }, { id: runId });
      await page.waitForFunction((want) => [...document.querySelectorAll<SVGElement>('[data-edge-id][data-taken="true"]')]
        .map((element) => element.dataset.edgeId).sort().join() === want, sorted(steps[1].matchedEdgeIds).join());
      await page.waitForSelector('[data-node-id="fast"][data-status="not-run"]');
      expect(await nodeStatuses(page)).toMatchObject({ input: "done", route: "done", fast: "not-run", final: "not-run" });
      await page.evaluate(({ id }) => { window.location.hash = `#/e/router?run=${encodeURIComponent(id)}`; }, { id: runId });
      await page.waitForFunction((count) => document.querySelectorAll('[data-edge-id][data-taken="true"]').length === count, steps[3].matchedEdgeIds.length);
      await page.waitForSelector('[data-node-id="final"][data-status="done"]');
      expect(await nodeStatuses(page)).toMatchObject({ input: "done", route: "done", fast: "done", slow: "not-run", final: "done" });
      // After Done the composer offers the next message (Send), the one filled button.
      expect(await page.locator(S.runSubmit).getAttribute("data-variant")).toBe("primary");
      expect(await calmViolations(page)).toEqual([]);
      // The screen-reader outline lists every node with its status, and status changes were announced.
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="outline"] button').length === 5);
      expect(await page.locator('[data-testid="outline"] button').count()).toBe(5);
      expect(await page.locator('[data-testid="outline"]').textContent()).toContain("route, agent, Done");
      await page.waitForFunction(() => (document.querySelector('[data-testid="announcer"]')?.textContent ?? "") !== "");
      expect(await page.locator('[data-testid="announcer"]').textContent()).not.toBe("");
      expectClean(watched);
      await watched.context.close();
    }, 90_000);

  it("keyboard paths: Mod+Enter runs, j opens the next node, Escape closes, [ moves a step, ? lists the shortcuts", async () => {
    const { watched, page } = await openPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="entries-home"][data-state="ready"]');
    // Home starts with focus in the first agent's ask box (lane U1; it replaced the "/" filter of the old entries list).
    await page.waitForFunction(() => /^ask-/.test(document.activeElement?.id ?? ""));
    expect(await page.evaluate(() => document.activeElement?.id)).toMatch(/^ask-/);
    await openEntry(page, "router");
    await fillRawInput(page, QUESTION);
    await page.locator(S.runInput).press("ControlOrMeta+Enter");
    await waitForRunStatus(page, "succeeded");
    const steps = (await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`)).checkpoints
      .filter((checkpoint: { phase: string }) => checkpoint.phase !== "finished");
    await page.locator("body").click({ position: { x: 5, y: 760 } });
    await page.keyboard.press("j");
    // A node opens its step view in the story's column (STUDIO-10X §6.3); j moves to the next node, Esc goes back.
    await page.waitForSelector(`${S.stepView}[data-node-id="input"]`);
    await page.keyboard.press("j");
    await page.waitForSelector(`${S.stepView}[data-node-id="route"]`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(S.stepView, { state: "detached" });
    await page.keyboard.press("[");
    await page.waitForFunction((want) => [...document.querySelectorAll<SVGElement>('[data-edge-id][data-taken="true"]')]
      .map((element) => element.dataset.edgeId).sort().join() === want, sorted(steps[2].matchedEdgeIds).join());
    await page.keyboard.press("?");
    await page.waitForSelector('[role="dialog"][aria-labelledby="shortcuts-title"]');
    await page.keyboard.press("Escape");
    await page.waitForSelector('[role="dialog"]', { state: "detached" });
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("fake-detector: the DOM node count equals GET graph for nested at xray 1 (and at xray 0)", async () => {
    const opened = await dev.api("/studio/v1/entries/nested/graph?xray=1");
    const closed = await dev.api("/studio/v1/entries/nested/graph");
    expect(opened.nodes.length).toBeGreaterThan(closed.nodes.length);
    const { watched, page } = await openPage();
    await page.goto(dev.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    await openEntry(page, "nested");
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length === count, closed.nodes.length);
    expect(await page.locator(S.flowNode).count()).toBe(closed.nodes.length);
    await page.locator('[data-node-id="research"] [data-testid="node-expand"]').click();
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length === count, opened.nodes.length);
    expect(await page.locator(S.flowNode).count()).toBe(opened.nodes.length);
    const shown = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-node-id]")].map((element) => element.dataset.nodeId!).sort());
    expect(shown).toEqual(opened.nodes.map((node: { id: string }) => node.id).sort());
    expect(page.url()).toContain("xray=1");
    await page.locator('[data-node-id="research:deep"] [data-testid="node-expand"]').waitFor();
    expect(await page.locator('[data-node-id="research:deep"] [data-testid="node-expand"]').count()).toBe(1);
    await page.locator('[data-node-id="research"] [data-testid="node-collapse"]').click();
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length === count, closed.nodes.length);
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("Cancel during route shows Stopped, not Failed", async () => {
    const { watched, page } = await openPage();
    await page.goto(dev.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    await openEntry(page, "router");
    await startRun(page, QUESTION);
    await page.waitForSelector('[data-node-id="route"][data-status="running"]');
    await page.locator(S.runAction).click();
    await waitForRunStatus(page, "cancelled");
    await page.waitForSelector('[data-node-id="route"][data-status="cancelled"]');
    expect(await page.locator(S.runStatus).textContent()).toBe("Stopped");
    expect(Object.values(await nodeStatuses(page))).not.toContain("failed");
    // The story says so too: the turn, its steps and its run line say Stopped, never Failed.
    await page.waitForSelector('[data-testid="turn"][data-status="cancelled"]');
    expect(await page.locator('[data-testid="story"]').textContent()).not.toContain("Failed");
    expect(await page.locator('[data-testid="step-row"][data-status="failed"]').count()).toBe(0);
    expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`)).status).toBe("cancelled");
    expect(await calmViolations(page)).toEqual([]);
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("an XSS payload in a run's output renders as text, and the sentinel stays unset", async () => {
    const payload = {
      question: '<img src=x onerror="window.__studioXss=1">', link: "javascript:window.__studioXss=2", html: "<script>window.__studioXss=3</script>"
    };
    const { watched, page } = await openPage();
    await page.goto(dev.link);
    await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
    await openEntry(page, "router");
    await startRun(page, payload);
    await waitForRunStatus(page, "succeeded");
    await page.locator(S.node("input")).click();
    await page.waitForSelector('[data-testid="step-did"]');
    // The step view shows what the step did as text: each payload appears as its own characters, never as markup.
    const text = await page.locator('[data-testid="step-did"]').textContent();
    for (const value of Object.values(payload)) expect(text).toContain(value);
    expect(await page.locator(`${S.stepView} img, ${S.stepView} script, ${S.stepView} a`).count()).toBe(0);
    expect(await page.evaluate(() => document.querySelectorAll('a[href^="javascript:"], img[src="x"]').length)).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __studioXss?: number }).__studioXss)).toBeUndefined();
    expect(await calmViolations(page)).toEqual([]);
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("serves a CSP nonce with zero violations (and the recorder catches a planted one); axe finds nothing serious in light or dark",
    async () => {
      const { watched, page } = await openPage();
      const response = await page.goto(dev.link);
      const csp = response!.headers()["content-security-policy"] ?? "";
      const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce).toBeDefined();
      expect(csp).toContain("default-src 'none'");
      expect(await response!.text()).toContain(`nonce="${nonce}"`);
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      await openEntry(page, "router");
      await startRun(page, QUESTION);
      await waitForRunStatus(page, "succeeded");
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        expect(await axeSerious(page), `axe on the run view (${theme})`).toEqual([]);
      }
      await page.locator(S.node("route")).click();
      await page.waitForSelector(S.stepView);
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        expect(await axeSerious(page), `axe on the step view (${theme})`).toEqual([]);
      }
      expectClean(watched);
      // Known positives: axe reports a control with no name, and a script without the nonce is blocked and reported.
      await page.evaluate(() => { const button = document.createElement("button"); button.id = "planted-unnamed"; document.body.append(button); });
      expect((await axeSerious(page)).join()).toContain("button-name");
      await page.evaluate(() => document.getElementById("planted-unnamed")?.remove());
      await page.evaluate(() => { const script = document.createElement("script"); script.textContent = "window.__planted = 1"; document.head.append(script); });
      await expect.poll(() => watched.violations.length).toBeGreaterThan(0);
      expect(watched.violations.join()).toMatch(/script-src/);
      expect(await page.evaluate(() => (window as unknown as { __planted?: number }).__planted)).toBeUndefined();
      await watched.context.close();
    }, 120_000);

  it("shows a gate only after the real request that calls for it: no key (401) and a protocol mismatch", async () => {
    const { watched, page } = await openPage();
    // Hold GET info behind a gate controlled by the test: the page must not guess before the server has answered.
    let answered = false;
    let releaseInfo = () => {};
    const infoReleased = new Promise<void>((resolve) => { releaseInfo = resolve; });
    try {
      await page.route("**/studio/v1/info", async (route) => {
        await infoReleased;
        answered = true;
        await route.fallback();
      });
      await page.goto(`${dev.url}/`);
      await page.waitForSelector('[data-testid="gate"][data-gate="checking"]');
      expect(answered).toBe(false);
      releaseInfo();
      await waitForGate(page, "no-token");
      expect(answered).toBe(true);
      // A tab that never had a key says how to get one (not "open Studio again"): the key and where omega dev keeps it.
      expect(await page.locator(S.gate).textContent()).toContain("Studio needs the Studio key to open.");
      expect(await page.locator(S.gate).textContent()).toContain("Open or paste the link omega dev printed, or paste the Studio key.");
      expect(await page.locator(S.gate).textContent()).toContain("omega dev keeps the Studio key in .omega/studio.key in the project, owner-only.");
      expect(await page.locator(S.flowNode).count()).toBe(0);
      // The real info answer, with a protocol version this page does not speak.
      const skewed = await watched.context.newPage();
      await skewed.route("**/studio/v1/info", async (route) => {
        const real = await route.fetch();
        const body = await real.json();
        await route.fulfill({ response: real, json: { ...body, supported: ["9.0"] } });
      });
      await skewed.goto(dev.link);
      await waitForGate(skewed, "skew");
      expect(await skewed.locator(S.gate).textContent()).toContain("9.0");
      expectClean(watched);
      await watched.context.close();
    } finally {
      releaseInfo();
    }
  }, 90_000);

  it("kill -9 of omega dev and a restart: unreachable, then token not accepted, then the run is Interrupted and Continue finishes it",
    async () => {
      const own = await workspace(`${engine}-restart`);
      const started: DevServer[] = [];
      try {
        const first = await startDev(own.project, own.env);
        started.push(first);
        const { watched, page } = await openPage();
        await page.goto(first.link);
        await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
        await openEntry(page, "router");
        await startRun(page, QUESTION);
        await page.waitForSelector('[data-node-id="route"][data-status="running"]');
        const runId = runIdOf(page);
        first.child.kill("SIGKILL");
        expect((await first.exited).signal).toBe("SIGKILL");
        await waitForGate(page, "unreachable");
        // Lane U1: while omega dev is away, a workspace is not shown (nothing faded under a banner); it says it comes back.
        await page.locator('[data-testid="away-view"]').waitFor();
        expect(await page.locator('[data-testid="away-view"]').count()).toBe(1);
        // A plain restart keeps the project's key (OD-1 b); this test is about the gate a new key brings, so it rotates.
        const second = await startDev(own.project, own.env, first.port, ["--new-key"]);
        started.push(second);
        await expect.poll(() => second.stdout()).toContain("1 run was cut off");
        // The stopped banner asks again by itself (no button); the rotated key then brings the card.
        await waitForGate(page, "rejected");
        await page.locator(S.gateKey).fill(second.link);
        await page.locator(S.gatePrimary).click();
        await waitForRunStatus(page, "interrupted");
        expect(await page.locator(S.runStatus).textContent()).toBe("Interrupted");
        expect(await page.locator(S.runAction).textContent()).toBe("Continue");
        expect(await page.locator(S.runAction).getAttribute("data-variant")).toBe("primary");
        await page.waitForSelector('[data-node-id="route"][data-status="interrupted"]');
        expect(await nodeStatuses(page)).toMatchObject({ input: "done", route: "interrupted" });
        expect(await calmViolations(page)).toEqual([]);
        const interrupted = await second.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
        expect(interrupted.status).toBe("interrupted");
        await page.locator(S.runAction).click();
        await page.getByTestId("continue-again-confirm").click(); // the step that was at work runs again (run/ContinueAgain.tsx)
        await waitForRunStatus(page, "succeeded");
        await page.waitForSelector('[data-node-id="final"][data-status="done"]');
        expect(await nodeStatuses(page)).toMatchObject({ input: "done", route: "done", fast: "done", slow: "not-run", final: "done" });
        const done = await second.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
        expect(done).toMatchObject({ id: runId, status: "succeeded", metadata: { resumedFromCheckpointId: interrupted.lastCheckpointId } });
        expect(await runStatus(page)).toBe("succeeded");
        expect(watched.elsewhere).toEqual([]);
        expect(watched.violations).toEqual([]);
        await watched.context.close();
      } finally {
        for (const server of started) server.child.kill("SIGKILL");
        await Promise.all(started.map((server) => server.exited));
        await rm(own.dir, { recursive: true, force: true });
      }
    }, 120_000);

  it.each(["normal", "run before graph"] as const)("a run waiting for a decision and a paused run (%s): icon and word, the waiting badge counts it, Continue finishes the paused one", async (ordering) => {
    const own = await workspace(`${engine}-waiting`);
    const server = await startDev(own.project, own.env);
    let releaseGraph = () => {};
    try {
      const { watched, page } = await openPage();
      await page.goto(server.link);
      await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
      expect(await page.locator(S.waitingBadge).count()).toBe(0);
      await openEntry(page, "review-gate");
      await startRun(page, { note: "please check" });
      await waitForRunStatus(page, "waiting");
      expect(await page.locator(S.runStatus).textContent()).toBe("Waiting for you");
      await page.waitForSelector('[data-node-id="review"][data-status="waiting"]');
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('[data-node-id="review"]')!).animationName)).toBe("pulse-slow");
      // The header counts what waits: read again when the page moves.
      await page.evaluate(() => { window.location.hash = "#/"; });
      await page.waitForSelector(S.waitingBadge);
      expect(await page.locator(S.waitingBadge).textContent()).toBe("1 waiting for you");
      expect(await calmViolations(page, 1)).toEqual([]);
      // A run paused at a breakpoint (started through the API), opened on the page: Paused, and Continue is the action.
      const paused = await server.api("/studio/v1/runs", { entry: "router", input: QUESTION, breakpoints: { before: ["final"] } });
      expect(paused.status).toBe("paused");
      if (ordering === "run before graph") {
        // Keep the real graph response pending while the independent run request completes.
        const graphReleased = new Promise<void>((resolve) => { releaseGraph = resolve; });
        await page.route("**/studio/v1/entries/router/graph*", async (route) => {
          await graphReleased;
          await route.fallback();
        });
      }
      await page.evaluate((id) => { window.location.hash = `#/e/router?run=${encodeURIComponent(id)}`; }, paused.id);
      await waitForRunStatus(page, "paused");
      expect(await page.locator(S.runStatus).textContent()).toBe("Paused");
      if (ordering === "run before graph") {
        await page.waitForSelector('.canvas-loading[aria-busy="true"]');
        expect(await page.locator('.canvas-loading[aria-busy="true"]').count()).toBe(1);
        expect(await page.locator(S.canvas).count()).toBe(0);
        expect(await nodeStatuses(page)).toEqual({});
      }
      releaseGraph();
      // The run and graph load independently on a deep link. Paused in the run bar is not canvas readiness.
      // Wait for the rendered node, not a delay or the expected status: the status assertion stays independent.
      await page.locator(S.node("final")).waitFor();
      expect(await nodeStatuses(page)).toMatchObject({ fast: "done", final: "paused" });
      expect(await page.locator(S.runAction).textContent()).toBe("Continue");
      expect(await calmViolations(page, 1)).toEqual([]);
      await page.locator(S.runAction).click();
      await waitForRunStatus(page, "succeeded");
      await page.waitForSelector('[data-node-id="final"][data-status="done"]');
      expect(await nodeStatuses(page)).toMatchObject({ final: "done" });
      expectClean(watched);
      await watched.context.close();
    } finally {
      releaseGraph();
      server.child.kill("SIGKILL");
      await server.exited;
      await rm(own.dir, { recursive: true, force: true });
    }
  }, 120_000);

  // Rewritten for STUDIO-10X §6.3 (lane U2 took the narrow notice away): below 1024 px the story takes the width and
  // everything that runs still works (Send, the map behind its own button and back), with no horizontal scroll (P10).
  it("below 600 px the story is the page: the answer, Send and the map behind its button work, with no horizontal scroll", async () => {
    const run = await dev.api("/studio/v1/runs", { entry: "router", input: QUESTION });
    expect(run.status).toBe("succeeded");
    const { watched, page } = await openPage({ viewport: { width: 390, height: 800 } });
    await page.goto(`${dev.url}/#/e/router?run=${encodeURIComponent(run.id)}&t=${dev.token}`);
    await page.waitForSelector('[data-testid="answer"]');
    // The key left the address bar; the old read-only notice is gone.
    expect(page.url()).toBe(`${dev.url}/#/e/router?run=${encodeURIComponent(run.id)}`);
    expect(await page.locator(S.narrowNotice).count()).toBe(0);
    await waitForRunStatus(page, "succeeded");
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The map opens from its button, full width, and comes back.
    await page.locator('[data-testid="map-open"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 5);
    expect(await page.locator(S.flowNode).count()).toBe(5);
    await page.locator('[data-testid="view-story"]').click();
    await page.waitForSelector('[data-testid="story"]');
    // Send works here: a second message runs and answers.
    await page.locator('[data-testid="composer-message"]').fill("Which lane now?");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="turn"][data-status="succeeded"]')]
      .some((turn) => turn.querySelector('[data-testid="turn-input"]')?.textContent === "Which lane now?"), null, { timeout: 30_000 });
    await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expectClean(watched);
    await watched.context.close();
  }, 90_000);

  it("reduced motion: the running pulse and the waiting pulse animate, a taken edge turns solid at once, and nothing moves under prefers-reduced-motion",
    async () => {
      // The animations of what `selector` matches, read in the same frame that shows exactly the `want` ids drawn:
      // the canvas can hold no edges at the moment the run bar says succeeded, so a read after a separate wait could
      // find nothing.
      const animationOf = async (page: Page, selector: string, idKey: "nodeId" | "edgeId", want: readonly string[]) =>
        (await (await page.waitForFunction(({ target, key, ids }) => {
          const elements = [...document.querySelectorAll<HTMLElement | SVGElement>(target)];
          if (elements.map((element) => element.dataset[key]).sort().join() !== ids) return false;
          return [...new Set(elements.map((element) => getComputedStyle(element).animationName))].sort();
        }, { target: selector, key: idKey, ids: sorted(want).join() })).jsonValue()) as string[];
      const seen: Record<string, Record<string, string[]>> = {};
      for (const reducedMotion of ["no-preference", "reduce"] as const) {
        const { watched, page } = await openPage({ reducedMotion });
        await page.goto(dev.link);
        await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
        await openEntry(page, "router");
        await startRun(page, QUESTION);
        const running = await animationOf(page, '[data-node-id="route"][data-status="running"]', "nodeId", ["route"]);
        await waitForRunStatus(page, "succeeded");
        // The edges the last step took, drawn as taken.
        const view = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
        const last = view.checkpoints.filter((checkpoint: { phase: string }) => checkpoint.phase !== "finished").at(-1);
        expect(last.matchedEdgeIds.length).toBeGreaterThan(0);
        const taken = await animationOf(page, ".edge-line.taken", "edgeId", last.matchedEdgeIds);
        await page.evaluate(() => { window.location.hash = "#/"; });
        await page.waitForSelector(`${S.entriesHome}[data-state="ready"]`);
        await openEntry(page, "review-gate");
        await startRun(page, { note: "motion" });
        const waiting = await animationOf(page, '[data-node-id="review"][data-status="waiting"]', "nodeId", ["review"]);
        // Nothing is left waiting for the next start.
        await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}/cancel`, {});
        seen[reducedMotion] = { running, taken, waiting };
        expectClean(watched);
        await watched.context.close();
      }
      // Calm rule 8 (STUDIO-10X §3) names the four kinds of motion; a taken edge drawing in is not one of them: lane U3's
      // map turns a taken edge solid at once (graph/map.css), so it never animates, with or without reduced motion.
      expect(seen).toEqual({
        "no-preference": { running: ["pulse"], taken: ["none"], waiting: ["pulse-slow"] },
        reduce: { running: ["none"], taken: ["none"], waiting: ["none"] }
      });
    }, 120_000);
});
