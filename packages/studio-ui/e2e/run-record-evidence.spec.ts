// Real run records from built omega dev. The router uses its keyless deterministic function model;
// the saved evaluation checks workflow status only, without a model judge or mocked HTTP routes.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright";
import { StudioClient } from "@omega/studio-protocol/client";
import { openEntry, STUDIO_SELECTORS as S, turnAction, waitForRunStatus } from "../src/testing/page-objects.js";
import { e2eEngines, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

describe.each(e2eEngines())("Saved run evidence in %s (built omega dev; deterministic function model)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let client: StudioClient;

  beforeAll(async () => {
    ws = await workspace(`run-record-evidence-${engine}`);
    dev = await startDev(ws.project, ws.env);
    client = new StudioClient({ baseUrl: dev.url, token: dev.token });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  it("shows empty saved evaluations, then a persisted passing score after reopening, without claiming notification delivery", async () => {
    const watched = await watchedContext(browser, { reducedMotion: "reduce" });
    try {
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "router");
      await page.locator(S.field("/question")).fill("Show the saved result.");
      await page.locator(S.runSubmit).click();
      await waitForRunStatus(page, "succeeded");
      const runId = new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
      expect(runId).toBeTruthy();
      const run = await client.getRun(runId!);
      expect(run.status).toBe("succeeded");
      expect(await page.getByTestId("turn").count()).toBe(1);
      const runsBefore = await client.listRuns();

      // Enter through the completed turn's ellipsis menu, not a directly mounted component.
      await turnAction(page, "record");
      const record = page.getByRole("dialog", { name: "Run record", exact: true });
      await record.waitFor();
      const evaluations = record.getByRole("region", { name: "Saved evaluations", exact: true });
      await evaluations.getByText("No saved evaluations for this run.", { exact: true }).waitFor();
      expect(await evaluations.getByTestId("run-evaluation").count()).toBe(0);
      expect((await client.runs.listEvaluations(run.id)).evaluations).toEqual([]);

      const notifications = record.getByRole("region", { name: "Run notifications", exact: true });
      await notifications.getByText("No notification evidence available for this run.", { exact: true }).waitFor();
      expect(await notifications.innerText()).toContain("Notification evidence records endpoint acceptance, not downstream delivery.");
      expect(await notifications.innerText()).not.toMatch(/\bdelivered\b/i);

      // Persist exactly one inline deterministic check against this existing run through the public client.
      const saved = await client.runs.evaluate(run.id, {
        evaluators: [{ id: "finished-successfully", kind: "workflow.status", params: { status: "succeeded" } }]
      });
      expect(saved).toMatchObject({ runId: run.id, score: 1, passed: true });
      expect(saved.evaluators).toHaveLength(1);
      expect(saved.evaluators[0]).toMatchObject({ id: "finished-successfully", kind: "workflow.status", params: { status: "succeeded" } });
      expect(saved.judges).toHaveLength(1);
      expect(saved.judges[0]).toMatchObject({ id: "finished-successfully", kind: "workflow.status", score: 1, passed: true });
      expect((await client.runs.listEvaluations(run.id)).evaluations).toEqual([saved]);

      await record.getByRole("button", { name: "Close the run record", exact: true }).click();
      await record.waitFor({ state: "detached" });
      await turnAction(page, "record");
      await record.waitFor();
      const result = evaluations.getByTestId("run-evaluation");
      await result.waitFor();
      expect(await result.count()).toBe(1);
      expect(await evaluations.getByText("No saved evaluations for this run.", { exact: true }).count()).toBe(0);
      expect(await result.locator("p").first().innerText()).toBe("Passed · Score: 1");
      expect(await result.innerText()).toContain(saved.id);
      expect(await result.innerText()).toContain("finished-successfully · workflow.status · Inline evaluator");
      expect(await result.innerText()).toContain("finished-successfully · workflow.status · Passed · Score: 1");
      expect(await result.innerText()).not.toMatch(/\bFailed\b|Status unavailable/);
      expect(await result.locator("time").getAttribute("datetime")).toBe(saved.createdAt);

      await notifications.getByText("No notification evidence available for this run.", { exact: true }).waitFor();
      expect(await notifications.innerText()).not.toMatch(/\bdelivered\b/i);
      expect(await evaluations.getByRole("alert").count()).toBe(0);
      expect(await notifications.getByRole("alert").count()).toBe(0);
      // Reading and evaluating an existing turn must not execute another turn.
      expect(await client.listRuns()).toEqual(runsBefore);
      expect(await page.getByTestId("turn").count()).toBe(1);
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
