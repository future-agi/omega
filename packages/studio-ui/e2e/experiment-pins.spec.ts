// Real browser selections and stored experiments from built omega dev; router uses a deterministic function model.
// This covers saved-check pins and the current setting, not selection of an older setting version.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { StudioClient, type StudioEvaluatorCreateRequest, type StudioExperimentCreateRequest } from "@omega/studio-protocol/client";
import { openEntry, STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const NAME = "pinned-status";
const FIRST: StudioEvaluatorCreateRequest = { name: NAME, judge: { kind: "workflow.status", params: { status: "succeeded" } } };
const SECOND: StudioEvaluatorCreateRequest = { name: NAME, judge: { kind: "workflow.status", params: { status: "failed" } } };

describe("Saved check pins in Chromium (built omega dev; deterministic function model)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let api: StudioClient;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("experiment-pins-chromium");
    dev = await startDev(ws.project, ws.env);
    api = new StudioClient({ baseUrl: dev.url, token: dev.token });
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("keeps a chosen check version after refresh and stores it without changing the active setting", async () => {
    const watched = await watchedContext(browser);
    try {
      await api.addDatasetRow("pinned-route", { input: { question: "Which lane?" } });
      await api.evaluators.create(FIRST);
      const preset = await api.createPreset("router", { name: "Route settings", config: { instructions: 'Answer {"route":"fast"}.' } });
      const active = await api.createPresetVersion(preset.id, { config: { instructions: 'Answer {"route":"fast"} or {"route":"slow"}.' } });
      expect(active.activeVersion).toBe(2);
      const catalogBefore = await api.presets("router");
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "router");
      await page.getByTestId("story-action-tests").click();
      const sheet = page.getByTestId("datasets-sheet");
      await sheet.waitFor();
      await sheet.locator('[data-testid="dataset-choice"][data-dataset="pinned-route"]').click();
      await expect.poll(() => sheet.getByTestId("dataset-row").count()).toBe(1);
      await sheet.getByTestId("dataset-claim").click();
      await sheet.getByTestId("experiment-preset").locator(`option[value="${preset.id}"]`).waitFor({ state: "attached" });
      await sheet.getByTestId("experiment-preset").selectOption(preset.id);
      expect(await sheet.getByTestId("experiment-preset").locator("option:checked").innerText()).toBe("Route settings · v2");
      // Isolate the saved evaluator: v1 passes this run; v2 would fail it.
      for (const checkbox of await sheet.getByTestId("experiment-judge").all()) await checkbox.uncheck();
      const pinned = sheet.getByRole("checkbox", { name: `Saved check ${NAME} v1`, exact: true });
      await pinned.check();
      expect(await pinned.getAttribute("data-ref")).toBe(`${NAME}@1`);
      await api.evaluators.create(SECOND);
      await sheet.getByTestId("saved-checks-refresh").click();
      const latest = sheet.getByRole("checkbox", { name: `Saved check ${NAME} v2`, exact: true });
      await latest.waitFor();
      expect(await pinned.isChecked()).toBe(true);
      expect(await latest.isChecked()).toBe(false);
      expect(await latest.getAttribute("data-ref")).toBe(`${NAME}@2`);

      const submitted = page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === "/studio/v1/experiments");
      await sheet.getByRole("button", { name: "Run tests", exact: true }).click();
      const body = (await submitted).postDataJSON() as StudioExperimentCreateRequest;
      expect(Object.hasOwn(body, "evaluators") ? body.evaluators : undefined).toEqual([{ ref: `${NAME}@1` }]);
      const experiment = sheet.locator('[data-testid="experiment"][data-status="completed"]');
      await experiment.waitFor({ timeout: 30_000 });
      const id = await experiment.getAttribute("data-experiment-id");
      expect(id).toBeTruthy();
      const stored = await api.experiment(id!);
      expect(stored).toMatchObject({ status: "completed", total: 1, done: 1, scored: 1, passed: 1, score: 1,
        preset: { id: preset.id, name: "Route settings", version: 2 } });
      const evaluators = Object.hasOwn(stored, "evaluators") ? stored.evaluators : [];
      expect(evaluators).toHaveLength(1);
      expect(evaluators[0]).toMatchObject({ kind: "workflow.status", params: { status: "succeeded" }, source: { name: NAME, version: 1 } });
      expect(stored.results).toHaveLength(1);
      expect(stored.results[0]).toMatchObject({ status: "scored", score: 1, passed: true });
      const runId = stored.results[0]!.runId;
      expect(runId).toBeTruthy();
      const run = await api.getRun(runId!);
      expect(run.status).toBe("succeeded");
      expect(Object.hasOwn(run, "preset") ? run.preset : undefined).toEqual({ id: preset.id, name: "Route settings", version: 2 });
      expect(await sheet.getByTestId("experiment-result").getAttribute("data-run-id")).toBe(runId);
      expect(await sheet.getByTestId("experiment-result").getAttribute("data-score")).toBe("1");
      expect(await api.preset(preset.id)).toEqual(active);
      expect(await api.presets("router")).toEqual(catalogBefore);
      expect(await api.evaluators.getVersion(NAME, 1)).toMatchObject(FIRST);
      expect(await api.evaluators.get(NAME)).toMatchObject({ ...SECOND, version: 2 });
    } finally {
      try {
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } finally { await watched.context.close(); }
    }
  }, 120_000);
});
