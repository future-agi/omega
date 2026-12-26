// What a project prints, on the page, end to end against the BUILT `omega dev`, in Chromium, Firefox and WebKit: a project
// whose tool really prints while its run goes on. From the turn's ⋯ the drawer shows the lines of the time this turn ran,
// follows new ones, never shows the project's secret, says that lines are placed by time, finds, saves, and closes with Esc.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import {
  openEntry,
  startRun,
  STUDIO_SELECTORS as S,
  turnAction,
  waitForRunStatus,
} from "../src/testing/page-objects.js";
import { screenshotAsIs } from "./u2-support.js";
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
  type EngineName,
} from "./harness.js";

const AXE = readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const SECRET = "warehouse-pass-81c2f7";
const ENTRY = `import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
console.log("the warehouse opens with " + process.env.WAREHOUSE_PASS);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pack = tool({ name: "pack", description: "Pack an order.", inputSchema: { type: "object", properties: { order: {} } },
  execute: async (args: { order?: unknown }) => {
    console.log("packing order " + String(args.order));
    console.log("\\u001b[32mpassword\\u001b[0m " + process.env.WAREHOUSE_PASS);
    await pause(700);
    console.error("Error: shelf 7 is empty\\n    at findShelf (warehouse.ts:12:9)");
    await pause(700);
    console.log("packed " + "x".repeat(400));
    return { packed: true };
  } });
export const workflow = defineWorkflow({ id: "warehouse", name: "Warehouse", steps: [inputStep("input"), toolStep("pack", pack, { arguments: { order: "{{input.order}}" } }), outputStep("final")] });
export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
`;
// Node may print a word of its own (a warning, how to trace it): the drawer rightly shows it, this test asks for the project's lines.
const ofNode = (line: string) => /^\(node:\d+\)|^\(Use `node /u.test(line);
const rows = async (page: Page) =>
  (await page.locator('[data-testid="output-row"] .output-text').allTextContents()).filter(
    (line) => !ofNode(line),
  );
const problems = async (page: Page) =>
  (
    await page
      .locator('[data-testid="output-row"][data-problem="true"] .output-text')
      .allTextContents()
  ).filter((line) => !ofNode(line));

describe.each(e2eEngines())(
  "the program's output in %s (built omega dev)",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;

    beforeAll(async () => {
      ws = await workspace(`output-${engine}`);
      const manifest = path.join(ws.project, "omega.studio.json"),
        declared = JSON.parse(await readFile(manifest, "utf8")) as {
          entries: unknown[];
          env?: object;
        };
      await mkdir(path.join(ws.project, "entries"), { recursive: true });
      await writeFile(path.join(ws.project, "entries", "warehouse.ts"), ENTRY);
      await writeFile(
        manifest,
        JSON.stringify({
          ...declared,
          env: { ...declared.env, WAREHOUSE_PASS: SECRET },
          entries: [
            ...declared.entries,
            {
              id: "warehouse",
              kind: "workflow",
              module: "./entries/warehouse.ts",
              export: "workflow",
            },
          ],
        }),
      );
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
    }, 120_000);

    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws?.dir !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it.each([
      ["light", 1440, 900],
      ["dark", 390, 844],
    ] as const)(
      "shows what was printed while the turn ran, %s at %i px",
      async (scheme, width, height) => {
        const watched = await watchedContext(browser, {
            viewport: { width, height },
            colorScheme: scheme,
            acceptDownloads: true,
          }),
          { context, elsewhere, violations, errors } = watched;
        try {
          const page = await context.newPage();
          await page.goto(dev.link);
          // On a phone the map lies behind the input, which opens by itself while there is no run.
          if (width < 600) await page.locator(S.entryRow("warehouse")).click();
          else await openEntry(page, "warehouse");
          await startRun(page, { order: `A-${width}` });
          await waitForRunStatus(page, "succeeded");
          await turnAction(page, "output");
          const drawer = page.locator('[data-testid="output-drawer"]');
          await drawer.waitFor();
          await expect
            .poll(() => rows(page), { timeout: 10_000 })
            .toEqual([
              `packing order A-${width}`,
              "password [redacted]",
              "Error: shelf 7 is empty",
              "    at findShelf (warehouse.ts:12:9)",
              `packed ${"x".repeat(400)}`,
            ]);
          expect(await problems(page)).toEqual([
            "Error: shelf 7 is empty",
            "    at findShelf (warehouse.ts:12:9)",
          ]);
          expect(await drawer.textContent()).toContain("What your project printed, by time.");
          await settledLook(page);
          await screenshotAsIs(
            page,
            engine,
            path.join(artifactsDir(), `program-output-${engine}-${scheme}-${width}.png`),
            watched,
          );
          // The words are drawn, not only there: a row whose content the browser skips keeps its text and shows none.
          expect(
            await page
              .locator('[data-testid="output-row"] .output-text')
              .evaluateAll(
                (texts) =>
                  texts.filter((text) => !text.checkVisibility({ contentVisibilityAuto: true }))
                    .length,
              ),
          ).toBe(0);
          // Nothing runs out of the drawer to the side, and nothing breaks an accessibility rule.
          expect(
            await drawer.evaluate((element) => element.scrollWidth <= element.clientWidth),
          ).toBe(true);
          await page.evaluate(AXE);
          const report = await page.evaluate(() =>
            (
              globalThis as unknown as {
                axe: {
                  run(
                    at: string,
                  ): Promise<{ violations: Array<{ id: string; nodes: Array<{ html: string }> }> }>;
                };
              }
            ).axe.run('[data-testid="output-drawer"]'),
          );
          expect(report.violations.map(({ id, nodes }) => [id, nodes[0]?.html])).toEqual([]);

          await page.locator('[data-testid="output-all"]').click();
          await expect.poll(() => rows(page)).toContain("the warehouse opens with [redacted]");
          expect(await page.content()).not.toContain(SECRET);
          await page.locator('[data-testid="output-find"]').fill("SHELF 7");
          await expect
            .poll(async () => new Set(await rows(page)))
            .toEqual(new Set(["Error: shelf 7 is empty"]));
          const [saved] = await Promise.all([
            page.waitForEvent("download"),
            page.locator('[data-testid="output-save"]').click(),
          ]);
          expect(saved.suggestedFilename()).toBe("program-output.txt");
          expect(await readFile(await saved.path(), "utf8")).toMatch(
            /^\d{4}-\S+Z err Error: shelf 7 is empty\n/u,
          );

          // Esc empties the search first, then closes the drawer.
          await page.locator('[data-testid="output-find"]').press("Escape");
          expect(await drawer.isVisible()).toBe(true);
          await page.locator('[data-testid="output-list"]').focus();
          await page.keyboard.press("Escape");
          await drawer.waitFor({ state: "detached" });
          expect([elsewhere, violations, errors]).toEqual([[], [], []]);
        } finally {
          await context.close();
        }
      },
      120_000,
    );

    it("follows a turn while it runs, and marks the lines of a moment with two runs", async () => {
      const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(dev.link);
        await openEntry(page, "warehouse");
        await startRun(page, { order: "first" });
        await turnAction(page, "output");
        await expect.poll(() => rows(page), { timeout: 10_000 }).toContain("packing order first");
        expect(await rows(page)).not.toContain(`packed ${"x".repeat(400)}`);
        await dev.api("/studio/v1/runs", { entry: "warehouse", input: { order: "second" } });
        await expect
          .poll(() => rows(page), { timeout: 10_000 })
          .toEqual(expect.arrayContaining(["packing order second", `packed ${"x".repeat(400)}`]));
        const both = page.locator('[data-testid="output-row"]', {
          hasText: "packing order second",
        });
        expect(await both.locator(".output-several").textContent()).toBe("2 runs");
        expect(await page.locator('[data-testid="output-drawer"]').textContent()).toContain(
          "a marked line can come from any of them",
        );
      } finally {
        await context.close();
      }
    }, 60_000);
  },
);

const VENV = process.env.LANGGRAPH_STATELESS_VENV ?? "";
const GRAPH = `import sys, time
from typing import TypedDict
from langgraph.graph import END, START, StateGraph


class State(TypedDict, total=False):
    order: str


def pack(state):
    print("packing order " + state["order"])
    time.sleep(6)
    print("shelf 7 is empty", file=sys.stderr)
    return {"order": state["order"] + " packed"}


builder = StateGraph(State)
builder.add_node("pack", pack)
builder.add_edge(START, "pack")
builder.add_edge("pack", END)
warehouse = builder.compile()
`;

// It needs a Python environment with langgraph and langgraph-checkpoint-sqlite: LANGGRAPH_STATELESS_VENV.
describe.skipIf(VENV === "").each(e2eEngines())(
  "the output of a Python project in %s (built omega dev)",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    beforeAll(async () => {
      ws = await workspace(`output-python-${engine}`);
      const project = path.join(ws.dir, "warehouse");
      mkdirSync(project);
      writeFileSync(path.join(project, "warehouse.py"), GRAPH);
      writeFileSync(
        path.join(project, "langgraph.json"),
        JSON.stringify({ dependencies: ["."], graphs: { warehouse: "./warehouse.py:warehouse" } }),
      );
      symlinkSync(VENV, path.join(project, ".venv"));
      dev = await startDev(project, ws.env);
      browser = await launchEngine(engine, ws.env);
    }, 120_000);
    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it("shows a print while the step still runs, as an ordinary line", async () => {
      const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      try {
        const page = await context.newPage();
        await page.goto(dev.link);
        await openEntry(page, "warehouse");
        await startRun(page, { order: "first" });
        await turnAction(page, "output");
        await expect.poll(() => rows(page), { timeout: 15_000 }).toContain("packing order first");
        // The step sleeps: its last line is not there yet.
        expect(await rows(page)).not.toContain("shelf 7 is empty");
        expect(await problems(page)).not.toContain("packing order first");
        await expect.poll(() => problems(page), { timeout: 15_000 }).toContain("shelf 7 is empty");
      } finally {
        await context.close();
      }
    }, 90_000);
  },
);
