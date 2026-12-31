// "If this chat is busy: Queue the new turn" and "Cancel the running one", end to end against the BUILT `omega dev`: the next turn
// is sent from the page while one runs, and the server does with it what was chosen.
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

const WASH = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
const wash = tool({ name: "wash", description: "Washes a bicycle.", inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ bike }) => { await new Promise((resolve) => setTimeout(resolve, 6000)); return { washed: bike }; } });
export const workflow = defineWorkflow({ id: "wash", name: "Wash bay", steps: [inputStep("input"), toolStep("wash", wash, { arguments: { bike: "{{input.bike}}" } }), outputStep("final")] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("a turn sent while one runs in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`busy-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "wash.ts"), WASH);
    const file = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { entries: object[] };
    manifest.entries.push({
      id: "wash",
      kind: "workflow",
      module: "./entries/wash.ts",
      export: "workflow",
      label: "Wash bay",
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

  it("Run several says how each run stands, also when the sheet is opened again", async () => {
    const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      await page.goto(`${dev.link.split("#")[0]!}#/e/wash`);
      await page.locator('[data-testid="run-many-open"]').click();
      await page.locator('[data-testid="run-many-inputs"]').fill('{"bike":"a"}\n{"bike":"b"}');
      await page.locator('[data-testid="run-many-start"]').click();
      const notice = () => page.locator('[data-testid="run-many-notice"]').textContent();
      await expect.poll(notice, { timeout: 40_000 }).toContain("Now: 2 done.");
      await page.locator('[data-testid="run-many-run"]').first().click();
      await expect.poll(() => page.url()).toContain("run=");
      await page.locator('[data-testid="run-many-open"]').click();
      await expect.poll(notice).toContain("Now: 2 done.");
    } finally {
      await context.close();
    }
  }, 90_000);

  it.each([
    ["enqueue", "Queue the new turn", ["succeeded", "succeeded"]],
    ["interrupt", "Cancel the running one", ["cancelled", "succeeded"]],
  ])(
    "%s: goes where Run settings say",
    async (choice, words, ended) => {
      const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="entries-home"]');
        await page.goto(`${dev.link.split("#")[0]!}#/e/wash`);
        await page.locator('[data-testid="run-settings-open"]').click();
        await page.locator('[data-testid="option-multitask"]').selectOption(choice);
        await page.locator('[data-testid="run-options-done"]').click();
        const send = async (bike: string) => {
          await page.locator("#run-input").fill(JSON.stringify({ bike }));
          await page.locator('[data-testid="run-submit"]').click();
        };
        await send("first");
        await page.locator('[data-testid="run-action"]').waitFor();
        await page
          .locator(`[data-testid="run-submit"][title="${words}"]`)
          .waitFor({ timeout: 5_000 });
        await send("second");
        await expect.poll(() => page.url(), { timeout: 20_000 }).toContain("#/t/");
        const thread = /#\/t\/([^?]+)/.exec(page.url())![1]!;
        const runs = async () => {
          const read = (await dev.api(`/studio/v1/threads/${thread}/runs`)) as {
            runs: { status: string; createdAt: string }[];
          };
          return [...read.runs]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
            .map((run) => run.status);
        };
        await expect.poll(runs, { timeout: 40_000 }).toEqual(ended);
      } finally {
        await context.close();
      }
    },
    120_000,
  );
});
