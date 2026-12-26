// Real setting versions and experiment persistence through built omega dev, with the support fixture's
// instruction-sensitive function model. Fixture setup uses the client; the test run starts through Tests.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

const DATASET = "setting-version-examples";
const NAME = "Saved support setting";
const CONFIG_V1 = { instructions: "Persona: Ada. Answer briefly." };
const CONFIG_V2 = { instructions: "Persona: Bo. Answer briefly." };

describe.each(e2eEngines())("Setting version pins in %s (built omega dev; deterministic function model)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let api: StudioClient;

  beforeAll(async () => {
    ws = await workspace(`setting-version-pins-${engine}`);
    dev = await startDev(ws.project, ws.env);
    api = new StudioClient({ baseUrl: dev.url, token: dev.token });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("runs tests with a pinned earlier setting version without changing the active version", async () => {
    const first = await api.createPreset("support", { name: NAME, config: CONFIG_V1 });
    expect(first).toMatchObject({ activeVersion: 1, latestVersion: 1 });
    const second = await api.createPresetVersion(first.id, { config: CONFIG_V2 });
    expect(second).toMatchObject({ id: first.id, activeVersion: 2, latestVersion: 2 });
    expect(second.versions.map(({ version, config }) => ({ version, config }))).toEqual([
      { version: 1, config: CONFIG_V1 }, { version: 2, config: CONFIG_V2 }
    ]);
    expect(await api.preset(first.id)).toEqual(second);
    await api.addDatasetRow(DATASET, { input: "hi" });
    const dataset = await api.dataset(DATASET);
    expect(dataset.rows).toHaveLength(1);

    const watched = await watchedContext(browser, { reducedMotion: "reduce" });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      // Agent entries open in Chat; their Graph view offers the empty workspace's Tests action.
      await page.locator(S.entryRow("support")).click();
      await page.getByTestId("mode-graph").click();
      await page.getByTestId("story-action-tests").click();
      const sheet = page.getByRole("dialog", { name: "Tests", exact: true });
      await sheet.waitFor();
      await sheet.locator(`[data-testid="dataset-choice"][data-dataset="${DATASET}"]`).click();
      await expect.poll(() => sheet.getByTestId("dataset-row").count()).toBe(1);
      await sheet.getByTestId("dataset-claim").click();

      const setting = sheet.getByTestId("experiment-preset");
      await setting.locator(`option[value="${first.id}"]`).waitFor({ state: "attached" });
      await setting.selectOption(first.id);
      const version = sheet.getByTestId("experiment-preset-version");
      await version.locator('option[value="2"]').waitFor({ state: "attached" });
      expect(await version.locator("option").allTextContents()).toEqual(["Active version (default)", "v1", "v2"]);
      expect(await version.inputValue()).toBe("");
      await version.selectOption("1");
      expect(await version.inputValue()).toBe("1");
      expect((await api.preset(first.id)).activeVersion).toBe(2);
      await sheet.getByRole("button", { name: "Run tests", exact: true }).click();

      const shown = sheet.locator('[data-testid="experiment"][data-status="completed"]');
      await shown.waitFor({ timeout: 30_000 });
      const experimentId = await shown.getAttribute("data-experiment-id");
      expect(experimentId).toBeTruthy();
      const experiment = await api.experiment(experimentId!);
      const pinned = { id: first.id, name: NAME, version: 1 };
      expect(experiment).toMatchObject({
        id: experimentId, entryId: "support", dataset: DATASET, status: "completed",
        total: 1, done: 1, scored: 1, passed: 1, preset: pinned
      });
      expect(experiment.results).toHaveLength(1);
      const result = experiment.results[0]!;
      expect(result).toMatchObject({ rowId: dataset.rows[0]!.id, status: "scored", runStatus: "succeeded", score: 1 });
      expect(result.runId).toBeTruthy();
      // The model voices the actual instructions: v2 would say Bo, and the source would have no persona.
      expect(await api.getRun(result.runId!)).toMatchObject({
        id: result.runId, status: "succeeded", preset: pinned, output: "Ada: Reply 1 to: hi"
      });

      // Pinning a test run neither activates the earlier version nor rewrites either saved configuration.
      expect(await api.preset(first.id)).toEqual(second);
      const catalog = await api.presets("support");
      expect(catalog.presets.find((preset) => preset.id === first.id)).toEqual(second);
    } finally {
      try {
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } finally {
        await watched.context.close();
      }
    }
  }, 90_000);
});
