// Stopping many ticked runs on the Runs page, in a real browser against the built omega dev: four runs of a workflow whose model
// answers after ten minutes, and one that has ended. "Running", all of them, Stop: each one is cancelled on the server and the
// ended one is as it was. In every engine, at 1440x900 and 390x844. Function models only; no provider is called.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunListPage, StudioRunView } from "@omega/studio-protocol";
import {
  artifactsDir,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  settledLook,
  startDev,
  watchedContext,
  workspace,
  type DevServer,
} from "./harness.js";
import { screenshotAsIs } from "./u2-support.js";

const entry = (
  id: string,
  answersAfterMs: number,
) => `import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "${id}-function-deterministic", respond: async () => { await new Promise((resolve) => setTimeout(resolve, ${answersAfterMs})); return "Done"; } });
export const workflow = defineWorkflow({ id: "${id}", name: "${id}", steps: [inputStep("input"), agentStep("work", agent({ id: "${id}-worker", name: "Worker", model: model.id, instructions: "Work.", memory: false }))], edges: [workflowEdge("input", "work")] });
export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
`;
let ws: Awaited<ReturnType<typeof workspace>>;
let server: DevServer;
const send = async <T>(method: string, route: string, body?: unknown): Promise<T> => {
  const token = new URLSearchParams(new URL(server.link).hash.slice(1)).get("t");
  const answer = await fetch(`${server.url}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      prefer: "respond-async",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(answer.ok, `${method} ${route} ${answer.status}`).toBe(true);
  return (await answer.json()) as T;
};
const start = async (id: string) =>
  (await send<StudioRunView>("POST", "/studio/v1/runs", { entry: id, input: "Go" })).id;
const statusOf = async (id: string) =>
  (await send<StudioRunView>("GET", `/studio/v1/runs/${id}`)).status;

beforeAll(async () => {
  ws = await workspace("runs-stop-selected");
  const manifestPath = path.join(ws.project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  for (const [id, ms] of [
    ["slow-work", 600_000],
    ["quick-work", 0],
  ] as const) {
    writeFileSync(path.join(ws.project, "entries", `${id}.ts`), entry(id, ms));
    manifest.entries.push({
      id,
      kind: "workflow",
      module: `./entries/${id}.ts`,
      export: "workflow",
      label: id,
    });
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  server = await startDev(ws.project, ws.env);
}, 120_000);
afterAll(async () => {
  killAllDevServers();
  if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
});

const at = (page: Page, id: string) => page.locator(`[data-testid="${id}"]`);

describe.each(e2eEngines())("Stop the selected runs in %s", (engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await launchEngine(engine, ws.env);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
  });

  it.each([
    [1440, 900],
    [390, 844],
  ])(
    "stops all running runs together at %ix%i",
    async (width, height) => {
      const ended = await start("quick-work");
      await expect.poll(() => statusOf(ended), { timeout: 20_000 }).toBe("succeeded");
      const going = await Promise.all(
        ["slow-work", "slow-work", "slow-work", "slow-work"].map(start),
      );
      for (const id of going) await expect.poll(() => statusOf(id)).toBe("running");
      const watched = await watchedContext(browser, { viewport: { width, height } });
      const page = await watched.context.newPage();
      const shot = async (state: string) => {
        await settledLook(page);
        await screenshotAsIs(
          page,
          engine,
          path.join(artifactsDir(), `runs-stop-${engine}-${width}-${state}.png`),
          watched,
        );
      };
      try {
        await page.goto(server.link, { waitUntil: "domcontentloaded" });
        await at(page, "entries-home").waitFor();
        await page.evaluate(() => {
          location.hash = "#/runs?status=running";
        });
        await expect.poll(() => at(page, "runs-row").count()).toBe(4);
        await at(page, "runs-select-all").click();
        await at(page, "runs-stop").click();
        await shot("asked");
        expect(
          await page.evaluate(() => (document.activeElement as HTMLElement).dataset.testid),
        ).toBe("runs-stop-keep");
        // Nothing is stopped by the question alone, nor by Keep them running.
        await page.keyboard.press("Enter");
        await at(page, "runs-stop").waitFor();
        expect(await statusOf(going[0]!)).toBe("running");
        await page.keyboard.press("Enter");
        await at(page, "runs-stop-confirm").click();
        await expect.poll(() => at(page, "runs-notice").innerText()).toBe("Stopped 4 runs.");
        expect(await Promise.all(going.map(statusOf))).toEqual(going.map(() => "cancelled"));
        expect(await statusOf(ended)).toBe("succeeded");
        // The list is read again under its filter: no run is running any more.
        await expect.poll(() => at(page, "runs-empty").count()).toBe(1);
        await at(page, "runs-status").selectOption("cancelled");
        await expect
          .poll(() => at(page, "runs-row").count())
          .toBe((await send<StudioRunListPage>("GET", "/studio/v1/runs?status=cancelled")).total);
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        ).toBe(0);
        await shot("stopped");
        expect([watched.errors, watched.violations, watched.elsewhere]).toEqual([[], [], []]);
      } finally {
        await watched.context.close();
      }
    },
    90_000,
  );

  it("says what is its own when somebody else stops some, and what came of it when the filter changes meanwhile", async () => {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    const four = async (): Promise<string[]> => {
      const going = await Promise.all(
        ["slow-work", "slow-work", "slow-work", "slow-work"].map(start),
      );
      for (const id of going) await expect.poll(() => statusOf(id)).toBe("running");
      return going;
    };
    const ask = async (): Promise<void> => {
      await page.evaluate(() => {
        location.hash = "#/runs?status=running";
      });
      await expect.poll(() => at(page, "runs-row").count()).toBe(4);
      await at(page, "runs-select-all").click();
      await at(page, "runs-stop").click();
    };
    try {
      await page.goto(server.link, { waitUntil: "domcontentloaded" });
      await at(page, "entries-home").waitFor();
      const first = await four();
      await ask();
      await send("POST", "/studio/v1/runs/cancel", { runIds: first.slice(0, 2) });
      await at(page, "runs-stop-confirm").click();
      await expect
        .poll(() => at(page, "runs-notice").innerText())
        .toBe("Stopped 2 runs. 2 runs had already ended or been stopped.");

      const second = await four();
      let release = (): void => undefined;
      const held = new Promise<void>((done) => {
        release = done;
      });
      await page.route("**/studio/v1/runs/cancel", async (route) => {
        await held;
        await route.continue();
      });
      await page.evaluate(() => {
        location.hash = "#/runs";
      });
      await expect.poll(() => at(page, "runs-row").count()).toBeGreaterThan(4);
      await ask();
      await at(page, "runs-stop-confirm").click();
      await at(page, "runs-status").selectOption("");
      const rows = page.locator(
        second.map((id) => `[data-testid="runs-row"][data-run-id="${id}"]`).join(", "),
      );
      await expect.poll(() => rows.count()).toBe(4);
      expect(await at(page, "runs-stop-confirm").count()).toBe(0);
      expect((await rows.allInnerTexts()).filter((text) => /Running/.test(text))).toHaveLength(4);
      release();
      await expect.poll(() => at(page, "runs-notice").innerText()).toBe("Stopped 4 runs.");
      await expect
        .poll(
          async () => (await rows.allInnerTexts()).filter((text) => /Running/.test(text)).length,
        )
        .toBe(0);
      expect(await Promise.all(second.map(statusOf))).toEqual(second.map(() => "cancelled"));
      expect([watched.errors, watched.violations, watched.elsewhere]).toEqual([[], [], []]);
    } finally {
      await watched.context.close();
    }
  }, 90_000);
});
