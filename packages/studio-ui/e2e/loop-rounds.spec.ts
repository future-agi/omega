// A tool step in a loop, end to end against the BUILT `omega dev`: each line of the story and each round's step view say what
// that round was called with, not what the first one was.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const SHELVES = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowEdge, workflowLoopEdge } from "@omega/core";
const count = tool({
  name: "count_shelf", description: "Counts the shelf after the one counted last.", inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ after }) => { const shelf = Number(after ?? 0) + 1; return { shelf, last: shelf === 3 }; }
});
export const workflow = defineWorkflow({
  id: "shelves", name: "Shelves",
  steps: [inputStep("input"), toolStep("count", count, { arguments: { after: "{{nodes.count.content.shelf}}" } }), outputStep("final")],
  edges: [workflowEdge("input", "count"),
    workflowLoopEdge("count", "count", { id: "next", label: "next shelf", until: { path: "output.content.last", equals: true }, maxPasses: 5 }),
    workflowEdge("count", "final", { kind: "fallback" })]
});
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("the rounds of a loop in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`rounds-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "shelves.ts"), SHELVES);
    const file = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { entries: object[] };
    manifest.entries.push({
      id: "shelves",
      kind: "workflow",
      module: "./entries/shelves.ts",
      export: "workflow",
      label: "Shelves",
    });
    writeFileSync(file, JSON.stringify(manifest));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  it("says on every line and in every step view what that round was called with", async () => {
    const run = (await dev.api("/studio/v1/runs", {
      entry: "shelves",
      input: { shelves: 3 },
    })) as { id: string };
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      await page.goto(`${dev.link.split("#")[0]!}#/e/shelves?run=${run.id}`);
      const group = page.locator('[data-testid="steps-group"]');
      await group.waitFor();
      if ((await group.getAttribute("data-open")) !== "true")
        await page.locator('[data-testid="steps-toggle"]').click();
      const lines = page.locator('[data-testid="step-row"][data-step-node="count"]');
      await expect
        .poll(() => lines.locator(".step-meta").allTextContents())
        .toEqual(["count_shelf(after: null)", "count_shelf(after: 1)", "count_shelf(after: 2)"]);
      await lines.nth(1).locator(".step-main").click();
      await expect
        .poll(() => page.locator('[data-testid="step-given"]').textContent())
        .toContain("after: 1");
      expect(await page.locator('[data-testid="step-view-calls-heading"]').textContent()).toBe(
        "Calls (1)",
      );
    } finally {
      await context.close();
    }
  }, 90_000);
});
