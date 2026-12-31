// What a person does on the page moves only what they meant to move, end to end against the BUILT `omega dev`: the message box
// grows with its text, a change in Monitor leaves the sheet where it is while the figures load, and a story of several long
// turns scrolls as far as the wheel turns and no further.
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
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

const LONG = `import { createOmega, defineWorkflow, inputStep, InMemoryTraceSink, outputStep, tool, toolStep } from "@omega/core";
const tell = tool({ name: "tell", description: "Tells a long story.", inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ about }) => Array.from({ length: 60 }, (_, line) => "Line " + (line + 1) + " about " + about + ".").join("\\n\\n") });
export const workflow = defineWorkflow({ id: "long", name: "Long", steps: [inputStep("input"), toolStep("tell", tell, { arguments: { about: "{{input.message}}" } }), outputStep("final")] });
export const app = createOmega({ tools: [tell], trace: new InMemoryTraceSink() });
`;
const sentences = (count: number) =>
  "The quick brown fox jumps over the lazy dog near the river bank. ".repeat(count);

describe.each(e2eEngines())("a page that stays put in %s (built omega dev)", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let thread: { id: string };
  const runs: string[] = [];

  beforeAll(async () => {
    ws = await workspace(`stays-put-${engine}`);
    writeFileSync(path.join(ws.project, "long.mjs"), LONG);
    const file = path.join(ws.project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { entries: object[] };
    manifest.entries.push({
      id: "long",
      kind: "workflow",
      module: "./long.mjs",
      export: "workflow",
      label: "Long",
      inputSchema: {
        type: "object",
        properties: { message: { type: "string" } },
        required: ["message"],
      },
    });
    writeFileSync(file, JSON.stringify(manifest));
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
    thread = (await dev.api("/studio/v1/threads", { entryId: "long" })) as { id: string };
    for (const about of ["boats", "trains", "kites", "clocks"]) {
      const run = (await dev.api(`/studio/v1/threads/${thread.id}/runs`, {
        input: { message: about },
      })) as { id: string };
      for (let at = 0; ; at += 1) {
        const { status } = (await dev.api(`/studio/v1/runs/${run.id}`)) as { status: string };
        if (status === "succeeded") break;
        if (at > 150) throw new Error(`the run about ${about} is ${status}`);
        await new Promise((next) => setTimeout(next, 200));
      }
      runs.push(run.id);
    }
  }, 180_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(hash: string, width = 1440, height = 900) {
    const watched = await watchedContext(browser, { viewport: { width, height } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((to) => {
      location.hash = to;
    }, hash);
    return { page, watched };
  }

  it.each([
    ["Graph", "#/e/long", "composer-message"],
    ["Chat", "#/e/support", "chat-input"],
  ])(
    "the message box of %s grows with its text, up to two fifths of the window",
    async (_where, hash, id) => {
      const { page, watched } = await open(hash);
      const box = page.getByTestId(id);
      await box.waitFor();
      const height = () =>
        box.evaluate((field) => Math.round(field.getBoundingClientRect().height));
      const hidden = () => box.evaluate((field) => field.scrollHeight - field.clientHeight);
      await box.fill(sentences(1));
      expect(await height(), "one line").toBe(49);
      await box.fill(sentences(8));
      const eight = await height();
      expect(eight, "eight sentences").toBeGreaterThan(80);
      expect(await hidden(), "nothing of them is scrolled away").toBeLessThanOrEqual(1);
      await box.fill(sentences(60));
      expect(await height(), "a very long text").toBe(360);
      expect(await hidden()).toBeGreaterThan(0);
      await box.fill("");
      expect(await height(), "empty again").toBe(49);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    60_000,
  );

  it.each([1440, 390])(
    "Monitor keeps its place at %d px while the figures of a changed option load",
    async (width) => {
      const { page, watched } = await open("#/", width);
      let hold: Promise<void> | undefined;
      await page.route("**/studio/v1/runs/analytics?**", async (route) => {
        await hold;
        await route.continue();
      });
      await page.getByTestId("monitor-open").click();
      const sheet = page.getByTestId("monitor-sheet");
      await page.waitForSelector('[data-testid="monitor-sheet"][data-state="ready"]');
      const places = () =>
        sheet.evaluate((element) => {
          const top = (id: string) =>
            Math.round(element.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().top);
          return {
            stats: top("monitor-stats"),
            body: top("monitor-body"),
            charts: top("monitor-charts"),
          };
        });
      const summary = page.getByTestId("monitor-controls-summary");
      if ((await summary.count()) > 0 && (await summary.getAttribute("aria-expanded")) === "false")
        await summary.click();
      const ranges = await page
        .locator('[data-testid^="monitor-range-"][role="radio"]')
        .evaluateAll((all) => all.map((item) => (item as HTMLElement).dataset.testid!));
      expect(ranges.length, "there are ranges to choose").toBeGreaterThan(2);
      const changes: Array<readonly [string, () => Promise<unknown>]> = [
        ...["model", "entry", "status"].map(
          (by) =>
            [`split by ${by}`, () => page.getByTestId("monitor-by").selectOption(by)] as const,
        ),
        ...ranges.map((id) => [id, () => page.getByTestId(id).click()] as const),
      ];
      // Any grouping turns the split on, whose legend then stays above the charts: that is done before the first look.
      await page.getByTestId("monitor-by").selectOption("status");
      await page.waitForSelector('[data-testid="monitor-split-legend"]');
      await page.waitForSelector('[data-testid="monitor-sheet"][data-state="ready"]');
      let changed = 0;
      for (const [name, change] of changes) {
        const before = await places();
        let release = () => {};
        hold = new Promise((done) => {
          release = done;
        });
        await change();
        const loading = await page
          .waitForSelector('[data-testid="monitor-sheet"][data-state="loading"]', { timeout: 700 })
          .catch(() => null);
        if (loading !== null) {
          changed += 1;
          expect(await places(), `${name}: while it loads`).toEqual(before);
          expect(await page.getByTestId("monitor-status").textContent()).toContain("Loading");
        }
        release();
        hold = undefined;
        await page.waitForSelector('[data-testid="monitor-sheet"][data-state="ready"]');
      }
      expect(changed, "options that load new figures").toBeGreaterThan(1);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    },
    90_000,
  );

  const scrollTop = (page: Page) =>
    page.locator(".story-scroll").evaluate((box) => Math.round(box.scrollTop));

  it("a story scrolls as far as the wheel turns, and the map follows the turn that is read", async () => {
    const { page, watched } = await open(`#/t/${thread.id}?run=${runs.at(-1)!}`);
    await expect.poll(() => page.locator('[data-testid="turn"]').count()).toBe(4);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(3_000);
    await page.waitForTimeout(800);
    const box = (await page.locator(".story-scroll").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const read = new Set<string>();
    for (let tick = 0; tick < 14; tick += 1) {
      const before = await scrollTop(page);
      if (before < 400) break;
      await page.mouse.wheel(0, -400);
      await page.waitForTimeout(700); // the turn read is said 150 ms after the wheel stops
      expect(before - (await scrollTop(page)), `tick ${tick + 1}`).toBe(400);
      read.add(
        await page.evaluate(() => new URLSearchParams(location.hash.split("?")[1]).get("run")!),
      );
    }
    expect(read.size, "the address followed the turns read").toBeGreaterThan(1);
    // A turn that is picked is still shown from its top.
    await page.evaluate(
      ([id, run]) => {
        location.hash = `#/t/${id}?run=${run}`;
      },
      [thread.id, runs[2]!],
    );
    // Its place is 16 px under the story's top, to the pixel a browser can scroll to.
    await expect
      .poll(() =>
        page.evaluate((run) => {
          const story = document.querySelector(".story-scroll")!.getBoundingClientRect().top;
          const top = document
            .querySelector(`[data-testid="turn"][data-run-id="${run}"]`)!
            .getBoundingClientRect().top;
          return Math.abs(top - story - 16);
        }, runs[2]!),
      )
      .toBeLessThanOrEqual(1);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 120_000);
});
