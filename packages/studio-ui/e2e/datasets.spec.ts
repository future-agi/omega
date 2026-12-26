// W16: local datasets and experiments on Omega Studio's page, end to end, in Chromium, Firefox and WebKit
// (Playwright 1.60.0) against the BUILT `omega dev` and its real worker, on a copy of the Studio fixture
// project. The only fake is the model: `router`'s route agent uses a function model (scripted,
// deterministic) that answers {"route":"fast"} after 1.5 s, so an experiment's progress is observable;
// `review-gate` has no model (its run waits at an approval until it is resumed).
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation
// and page error. Stored runs are read straight from omega dev's SQLite store (read-only). WebKit reports a
// screenshot's own style element as a CSP violation, so there screenshots are taken only after the checks.

import { readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, openEntry, STUDIO_SELECTORS as S, turnAction, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  artifactsDir, e2eEngines, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const D = {
  addOpen: '[data-testid="dataset-add-open"]', name: '[data-testid="dataset-name"]', addSave: '[data-testid="dataset-add-save"]',
  added: '[data-testid="dataset-added"]', open: '[data-testid="turn-action-tests"]', sheet: '[data-testid="datasets-sheet"]',
  close: '[data-testid="datasets-sheet-close"]', row: '[data-testid="dataset-row"]', preset: '[data-testid="experiment-preset"]',
  judge: (id: string) => `[data-testid="experiment-judge"][data-judge="${id}"]`,
  judgeText: (id: string) => `[data-testid="experiment-judge-text"][data-judge="${id}"]`,
  start: '[data-testid="experiment-start"]', experiment: '[data-testid="experiment"]', done: '[data-testid="experiment-done"]',
  result: '[data-testid="experiment-result"]', runLink: '[data-testid="experiment-run-link"]', progress: '[data-testid="experiment-progress"]',
  progressOpen: '[data-testid="experiment-progress-open"]'
} as const;
const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const hashParams = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "");

interface StoredRun { readonly input: unknown; readonly metadata: Record<string, unknown> }

/** Each run's input and metadata as omega dev's own run table stored them (read-only). */
async function storedRuns(project: string, runIds: readonly string[]): Promise<StoredRun[]> {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path.join(project, ".omega", "studio", "studio.sqlite"), { readOnly: true });
  try {
    return runIds.map((runId) => {
      const row = db.prepare("SELECT input_json FROM studio_runs WHERE id = ?").get(runId) as { input_json?: unknown } | undefined;
      if (typeof row?.input_json !== "string") throw new Error(`run ${runId} is not stored`);
      const input = JSON.parse(row.input_json) as { input: unknown; metadata?: Record<string, unknown> };
      return { input: input.input, metadata: input.metadata ?? {} };
    });
  } finally { db.close(); }
}

async function axeSerious(page: Page, where: string): Promise<void> {
  await page.evaluate(AXE);
  const found = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: { run(context: Document, options: object): Promise<{ violations: any[] }> } }).axe;
    const result = await axe.run(document, { resultTypes: ["violations"] });
    return result.violations.filter((item) => item.impact === "serious" || item.impact === "critical")
      .map((item) => `${item.id}: ${item.nodes.map((node: { target: string[] }) => node.target.join(" ")).join(" | ")}`);
  });
  expect(found, `axe on ${where}`).toEqual([]);
}

describe.each(e2eEngines())("W16 local datasets and experiments in %s (built omega dev; router's model is scripted, deterministic)",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let watched: WatchedContext;
    let page: Page;

    beforeAll(async () => {
      ws = await workspace(`datasets-${engine}`);
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
      watched = await watchedContext(browser);
      page = await watched.context.newPage();
    }, 120_000);

    /** A screenshot for the owner; on WebKit only after the CSP checks (`last`), which its own style element would trip. */
    const shot = async (name: string, last = false) => {
      if (engine === "webkit" && !last) return;
      await page.screenshot({ path: path.join(artifactsDir(), `w16-${name}-${engine}.png`), caret: "initial" });
    };

    // Only this engine's omega dev is stopped here: under load a slow close must not reach the next engine's server.
    afterAll(async () => {
      dev?.child.kill("SIGKILL");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    }, 60_000);

    it("Keep as a test on the route step: the test is the turn (its input and answer), kept from that step, in .omega/studio/datasets/lanes.jsonl", async () => {
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "router");
      // No tests yet: no Tests link (no teaser).
      expect(await page.locator('[data-testid="story-action-tests"]').count()).toBe(0);
      await page.locator(S.field("/question")).fill("Which lane?");
      await page.locator(S.runSubmit).click();
      await waitForRunStatus(page, "succeeded");
      const runId = hashParams(page).get("run")!;
      await page.locator(S.node("route")).click();
      await page.waitForSelector(`${S.stepView}[data-node-id="route"]`);
      await page.locator(D.addOpen).click();
      await page.locator(D.name).fill("lanes");
      await shot("add-to-dataset");
      await page.locator(D.addSave).click();
      await page.waitForSelector(`${D.added}:text-is("Kept in lanes · 1 test")`);
      const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      const step = run.steps.find((item: { nodeId: string }) => item.nodeId === "route");
      const dataset = await dev.api("/studio/v1/datasets/lanes");
      expect(dataset.rows).toHaveLength(1);
      // Verdict S1-r9 #2: a test sends the whole agent what the turn was given; the turn's answer is its reference.
      expect(dataset.rows[0].input).toEqual({ question: "Which lane?" });
      expect(dataset.rows[0].output).toEqual(run.output);
      expect(dataset.rows[0].source).toEqual({ runId, nodeId: "route", superstep: step.superstep, entryId: "router" });
      const file = path.join(ws.project, ".omega", "studio", "datasets", "lanes.jsonl");
      expect(dataset.location).toBe(file);
      expect(readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual(dataset.rows);
      // The answer's ⋯ offers Tests… now that there is one, and the sheet says it all in words (verdict S1-r9 #3): the agent
      // by its name, the test as what it sends and was answered, the step it was kept from by its name on the map; no id,
      // no runtime record, none of the words §4 keeps off the page.
      await page.locator(S.stepViewBack).click();
      await turnAction(page, "tests");
      await page.waitForSelector(`${D.row}`);
      expect(await page.locator('[data-testid="tests-about"]').innerText()).toContain("with Router");
      expect(await page.locator('[data-testid="dataset-row-input"]').innerText()).toBe("Sends Which lane?");
      expect(await page.locator('[data-testid="dataset-row-output"]').innerText()).toBe("Answered route: fast");
      expect(await page.locator('[data-testid="dataset-row-source"]').innerText()).toBe("Kept from Route");
      // The file's own path (.omega/studio/datasets/…) is the spec's (§6.15), so it is left out of the word check.
      const shownFile = await page.locator('[data-testid="dataset-file"]').innerText();
      const words = (await page.locator(D.sheet).innerText()).replace(shownFile, "");
      expect(words).not.toMatch(/agentId|sessionId|traceId|\b(run|workflow_run|row)_[0-9a-f-]{6,}|\b(rows?|nodes?|datasets?|entry|entries|experiments?)\b/i);
      for (const label of ["Finishes as Done", "Finishes without a failed step", "Answer mentions", "These steps ran"]) expect(words).toContain(label);
      expect(words).toContain("In tests, every tool call that asks first is approved.");
      await page.locator(D.close).click();
      await page.waitForSelector(D.sheet, { state: "detached" });
      expect(await calmViolations(page)).toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
    }, 90_000);

    it("fake-detector: a 3-row experiment under preset A shows '3 of 3', stays usable meanwhile; exactly 3 scores, each linked to a stored run "
      + "whose input equals its row", async () => {
      // Two more rows, written by hand, and preset A of router.
      await dev.api("/studio/v1/datasets/lanes/rows", { input: { question: "Is it busy?" }, output: { route: "fast" } });
      await dev.api("/studio/v1/datasets/lanes/rows", { input: { question: "Any detours?" } });
      const instructions = 'Answer {"route":"fast"} or {"route":"slow"}.';
      const presetA = await dev.api("/studio/v1/entries/router/presets", { name: "A", config: { instructions } });
      await dev.api("/studio/v1/evaluators", { name: "quality", judge: { kind: "workflow.status", params: { status: "succeeded" } } });
      await dev.api("/studio/v1/evaluators", { name: "quality", judge: { kind: "workflow.no_failed_steps" } });
      const rows = (await dev.api("/studio/v1/datasets/lanes")).rows as Array<{ id: string; input: unknown }>;
      expect(rows).toHaveLength(3);
      await turnAction(page, "tests");
      await page.waitForSelector(D.sheet);
      await page.waitForFunction((count) => document.querySelectorAll('[data-testid="dataset-row"]').length === count, 3);
      await page.waitForSelector(`${D.preset} option[value="${presetA.id}"]`, { state: "attached" });
      await page.locator(D.preset).selectOption(presetA.id);
      await page.getByRole("checkbox", { name: "Saved check quality v2", exact: true }).check();
      await page.locator(D.judge("nodes-completed")).check();
      // Steps by their names on the map (sent as their ids).
      await page.locator(D.judgeText("nodes-completed")).fill("Route, Fast lane, Final");
      expect(await calmViolations(page)).toEqual([]);
      await axeSerious(page, "the datasets sheet");
      await page.locator(D.start).click();
      await page.waitForSelector(`${D.experiment}[data-status="running"]`);
      const experimentId = (await page.locator(D.experiment).getAttribute("data-experiment-id"))!;
      // Background progress: close the sheet and keep using the page while the rows run.
      await page.keyboard.press("Escape");
      await page.waitForSelector(D.sheet, { state: "detached" });
      const seen: string[] = [];
      const progressText = async () => (await page.locator(D.progress).textContent())?.trim() ?? "";
      await page.waitForSelector(`${D.progress}[data-status="running"]`);
      seen.push(await progressText());
      await page.locator(S.node("final")).click();
      await page.waitForSelector(`${S.stepView}[data-node-id="final"]`);
      await page.locator(S.node("input")).click();
      await page.waitForSelector(`${S.stepView}[data-node-id="input"]`);
      const meanwhile = await progressText();
      seen.push(meanwhile);
      await shot("progress");
      expect(await page.locator(D.progress).getAttribute("data-status"), "the tests were still running while the page was used").toBe("running");
      await page.waitForSelector(`${D.progress}[data-status="completed"]`, { timeout: 30_000 });
      seen.push(await progressText());
      expect(seen.at(-1)).toBe("Tests 3 of 3");
      expect(seen.slice(0, -1).every((text) => /^Tests [0-2] of 3$/.test(text)), seen.join(" | ")).toBe(true);
      // The results: 3 of 3, three scored rows.
      await page.locator(D.progressOpen).click();
      await page.waitForSelector(`${D.experiment}[data-status="completed"]`);
      expect(await page.locator(D.done).textContent()).toBe("3 of 3");
      const shown = await page.locator(D.result).evaluateAll((items) => items.map((item) => ({
        rowId: item.getAttribute("data-row-id"), runId: item.getAttribute("data-run-id"), status: item.getAttribute("data-status"),
        score: item.getAttribute("data-score")
      })));
      expect(shown.map((item) => [item.rowId, item.status, item.score])).toEqual(rows.map((row) => [row.id, "scored", "1"]));
      await shot("experiment");
      // The fake-detector: exactly 3 scores, each linked to a stored run whose input equals its dataset row.
      const experiment = await dev.api(`/studio/v1/experiments/${experimentId}`);
      expect(experiment).toMatchObject({ status: "completed", total: 3, done: 3, scored: 3, preset: { id: presetA.id, name: "A", version: 1 } });
      expect(Object.hasOwn(experiment, "evaluators") ? experiment.evaluators : undefined)
        .toContainEqual(expect.objectContaining({ source: { name: "quality", version: 2 } }));
      expect(experiment.results.map((result: { score: number | null }) => result.score)).toEqual([1, 1, 1]);
      const runIds = experiment.results.map((result: { runId: string }) => result.runId) as string[];
      expect(new Set(runIds).size).toBe(3);
      expect(shown.map((item) => item.runId)).toEqual(runIds);
      const stored = await storedRuns(ws.project, runIds);
      stored.forEach((run, index) => {
        expect(run.input).toEqual(rows[index]!.input);
        expect(run.metadata.studioExperiment).toEqual({ id: experimentId, dataset: "lanes", rowId: rows[index]!.id, index });
        expect(run.metadata.studioPreset).toMatchObject({ id: presetA.id, version: 1 });
      });
      // A result's link opens its run: the run's input step shows the row's input.
      await page.locator(D.runLink).nth(1).click();
      await page.waitForSelector(D.sheet, { state: "detached" });
      await page.waitForFunction((id) => window.location.hash.includes(`run=${id}`), runIds[1]!);
      await waitForRunStatus(page, "succeeded");
      await page.locator(S.node("input")).click();
      await page.waitForSelector(`${S.stepView}[data-node-id="input"] [data-testid="step-did"]`);
      expect(await page.locator('[data-testid="step-did"]').textContent()).toContain("Is it busy?");
      expect(await calmViolations(page)).toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await shot("run-of-row-2", true);
    }, 120_000);

    it("a row whose run stops at an approval shows 'Waiting for you', never a score, until a person answers it; then it is scored", async () => {
      // review-gate (no model): a run waits at `review` until it is resumed with an approval decision.
      // Only this test's own reports count (WebKit reported the previous test's last screenshot as a CSP violation).
      const before = { elsewhere: watched.elsewhere.length, violations: watched.violations.length, errors: watched.errors.length };
      await dev.api("/studio/v1/datasets/gate/rows", { input: { question: "Ship it?" } });
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "review-gate");
      // A new conversation has no answer (and so no ⋯) yet: its Tests link opens the sheet.
      await page.locator('[data-testid="story-action-tests"]').click();
      await page.waitForSelector(D.sheet);
      await page.locator('[data-testid="dataset-choice"][data-dataset="gate"]').click();
      await page.waitForFunction((count) => document.querySelectorAll('[data-testid="dataset-row"]').length === count, 1);
      // Written by hand, so nobody can tell whose it is: it runs once somebody says so.
      expect(await page.locator(D.start).count()).toBe(0);
      await page.getByTestId("dataset-claim").click();
      await page.locator(D.start).click();
      await page.waitForSelector(`${D.result}[data-status="waiting"]`, { timeout: 30_000 });
      const waiting = page.locator(D.result).first();
      expect(await waiting.locator(".experiment-result-score").textContent()).toBe("Waiting for you");
      expect(await waiting.getAttribute("data-score")).toBe("");
      expect(await page.locator(D.done).textContent()).toBe("0 of 1");
      const experimentId = (await page.locator(D.experiment).getAttribute("data-experiment-id"))!;
      const runId = (await waiting.getAttribute("data-run-id"))!;
      expect(runId).not.toBe("");
      // The run bar's chip says the experiment is held by a person, not running on.
      await page.keyboard.press("Escape");
      await page.waitForSelector(D.sheet, { state: "detached" });
      await page.waitForSelector(`${D.progress}[data-status="running"] .tone-warning`);
      expect((await page.locator(D.progress).textContent())?.trim()).toBe("Tests 0 of 1");
      await shot("waiting");
      const parked = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect(parked.status).toBe("waiting");
      expect((await dev.api(`/studio/v1/experiments/${experimentId}`)).results[0]).toMatchObject({ status: "waiting", score: null });
      // A person approves the run: it ends, and only then is the row scored.
      await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}/resume`, {
        checkpointId: parked.checkpoints.at(-1).id, approval: { nodeId: "review", approved: true }
      });
      await page.waitForSelector(`${D.progress}[data-status="completed"]`, { timeout: 30_000 });
      expect((await page.locator(D.progress).textContent())?.trim()).toBe("Tests 1 of 1");
      await page.locator(D.progressOpen).click();
      await page.waitForSelector(`${D.result}[data-status="scored"]`);
      expect(await page.locator(D.result).first().locator(".experiment-result-score").textContent()).toBe("1.00 · passed");
      expect(await dev.api(`/studio/v1/experiments/${experimentId}`)).toMatchObject({ status: "completed", done: 1, scored: 1, passed: 1 });
      expect(await calmViolations(page)).toEqual([]);
      expect(watched.elsewhere.slice(before.elsewhere), "non-loopback requests").toEqual([]);
      expect(watched.violations.slice(before.violations), "CSP violations").toEqual([]);
      expect(watched.errors.slice(before.errors), "page errors").toEqual([]);
      await shot("waiting-scored", true);
    }, 120_000);

    it("adds a manual example through the form without starting a conversation", async () => {
      const before = { elsewhere: watched.elsewhere.length, violations: watched.violations.length, errors: watched.errors.length };
      const directory = path.join(ws.project, ".omega", "studio", "datasets");
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "manual-examples.jsonl"), "");
      const runsBefore = await dev.api("/studio/v1/runs");
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "router");
      await page.locator('[data-testid="story-action-tests"]').click();
      await page.locator('[data-testid="dataset-choice"][data-dataset="manual-examples"]').click();
      const form = page.locator('[data-testid="dataset-example-form"]');
      await form.waitFor({ timeout: 10_000 });
      const input = { question: "A regression before a conversation", nested: [0, false, null, "雪"] };
      const output = { route: "fast", detail: { count: 0, ready: false } };
      await form.getByLabel("Input (JSON)", { exact: true }).fill(JSON.stringify(input));
      await form.getByLabel("Reference output (JSON, optional)", { exact: true }).fill(JSON.stringify(output));
      const posted = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/studio/v1/datasets/manual-examples/rows");
      await form.getByRole("button", { name: "Add example", exact: true }).click();
      expect((await posted).postDataJSON()).toEqual({ input, output });
      await page.waitForSelector('[data-testid="dataset-view"][data-dataset="manual-examples"] [data-testid="dataset-row"]');
      const dataset = await dev.api("/studio/v1/datasets/manual-examples");
      expect(dataset.rows).toHaveLength(1);
      expect(dataset.rows[0]).toMatchObject({ input, output, source: null });
      expect(await page.locator('[data-testid="dataset-row-input"]').innerText()).toContain(input.question);
      expect(await dev.api("/studio/v1/runs")).toEqual(runsBefore);
      expect(watched.elsewhere.slice(before.elsewhere), "non-loopback requests").toEqual([]);
      expect(watched.violations.slice(before.violations), "CSP violations").toEqual([]);
      expect(watched.errors.slice(before.errors), "page errors").toEqual([]);
      await page.locator(D.close).click();
    }, 60_000);
  });
