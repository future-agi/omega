// A cancel in a run where another step already failed, in Chromium, Firefox and WebKit against the BUILT
// `omega dev`, on a copy of the Studio fixture project with one more entry, `check-draft`: `check` and `draft`
// run in the same step on function models (deterministic); `check` fails on its own at once and `draft` waits.
// Cancelling stops `draft`, which the page shows Cancelled, while `check` stays Failed, live and when the run
// is opened again. Every non-loopback request is aborted and recorded (there must be none).

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { nodeStatuses, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName } from "./harness.js";

const ENTRY = `// check-draft: input -> (check, draft) in one step. check's model throws at once; draft's answers after 60 s.
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const checker = functionModel({ id: "checker-function-deterministic", respond: async () => { throw new Error("The checker found a problem."); } });
const drafter = functionModel({ id: "drafter-function-deterministic", respond: async () => {
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  return "Draft";
} });

export const workflow = defineWorkflow({
  id: "check-draft",
  name: "Check and draft",
  steps: [
    inputStep("input"),
    agentStep("check", agent({ id: "checker", name: "Checker", model: checker.id, instructions: "Check the request.", memory: false })),
    agentStep("draft", agent({ id: "drafter", name: "Drafter", model: drafter.id, instructions: "Draft a reply.", memory: false }))
  ],
  edges: [workflowEdge("input", "check"), workflowEdge("input", "draft")]
});

export const app = createOmega({ providers: [checker, drafter], trace: new InMemoryTraceSink() });
`;

/** Adds the `check-draft` entry to the copied fixture project. */
function addEntry(project: string): void {
  writeFileSync(path.join(project, "entries", "check-draft.ts"), ENTRY);
  const manifestPath = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  manifest.entries.push({ id: "check-draft", kind: "workflow", module: "./entries/check-draft.ts", export: "workflow", label: "Check and draft" });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";

describe.each(e2eEngines())("Cancel in %s: only the step the cancel stopped is Cancelled (built omega dev; function models (deterministic))",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;

    beforeAll(async () => {
      ws = await workspace(`cancel-step-${engine}`);
      addEntry(ws.project);
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
    }, 120_000);

    afterAll(async () => {
      // Before any await: a teardown that outlives its hook timeout keeps running, and must never reach the next engine's server.
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    }, 60_000);

    it("check failed on its own stays Failed; draft, which the cancel stopped, is Cancelled, live and when the run is opened again", async () => {
      const watched = await watchedContext(browser);
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "check-draft");
      await startRun(page, { request: "Reply to the customer" });
      await page.waitForSelector('[data-node-id="check"][data-status="failed"]');
      await page.waitForSelector('[data-node-id="draft"][data-status="running"]');
      expect(await page.locator(S.runAction).textContent()).toContain("Stop");
      await page.locator(S.runAction).click();
      await waitForRunStatus(page, "cancelled");
      expect(await nodeStatuses(page)).toMatchObject({ input: "done", check: "failed", draft: "cancelled" });
      const runId = runIdOf(page);
      const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect(run.status).toBe("cancelled");
      expect(Object.fromEntries(run.steps.map((step: { nodeId: string; status: string }) => [step.nodeId, step.status])))
        .toEqual({ input: "succeeded", check: "failed", draft: "failed" });

      // The same run opened again: read whole from the server, not from the stream.
      const again = await watched.context.newPage();
      await again.goto(`${dev.url}/#/e/check-draft?run=${encodeURIComponent(runId)}&t=${dev.token}`);
      await waitForRunStatus(again, "cancelled");
      // The run bar can answer before the canvas draws the graph: wait for the node, then read every status.
      await again.waitForSelector('[data-node-id="draft"][data-status="cancelled"]');
      expect(await nodeStatuses(again)).toMatchObject({ input: "done", check: "failed", draft: "cancelled" });
      // The step view says the same: draft's step was cancelled (no error of its own), check's failed with its own error.
      await again.locator(`${S.node("draft")}[data-testid="studio-node"]`).click();
      await again.waitForSelector('[data-testid="step-view"][data-node-id="draft"]');
      expect(await again.locator('[data-testid="step-view-title"]').innerText()).toContain("Cancelled");
      expect(await again.locator('[data-testid="step-did-cancelled"]').innerText()).toBe("Cancelled before it finished.");
      await again.locator(`${S.node("check")}[data-testid="studio-node"]`).click();
      await again.waitForSelector('[data-testid="step-view"][data-node-id="check"]');
      expect(await again.locator('[data-testid="step-view-title"]').innerText()).toContain("Failed");
      expect(await again.locator('[data-testid="step-did-error"]').innerText()).toContain("The checker found a problem.");
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }, 120_000);
  });
