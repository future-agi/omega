// Keep the rendered edge inventory tied to the real graph, before and after a live run.
import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { openEntry, startRun, STUDIO_SELECTORS as S, takenEdgeIds, waitForRunStatus } from "../src/testing/page-objects.js";
import { artifactsDir, e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

const sorted = (ids: readonly string[]) => [...ids].sort();

describe.each(e2eEngines())("canvas edge inventory in %s", (engine) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  beforeAll(async () => {
    ws = await workspace(`canvas-edges-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);
  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function inventory(page: Page): Promise<string[]> {
    return page.locator('[data-testid="studio-edge"]').evaluateAll((edges) => edges.map((edge) => edge.getAttribute("data-edge-id")!).sort());
  }

  for (const reducedMotion of ["no-preference", "reduce"] as const) for (let sample = 0; sample < 4; sample += 1) {
    const missingResize = sample === 3;
    it(`retains every edge across live run navigation and step selection (${reducedMotion}, ${missingResize ? "missing node resize notifications" : `sample ${sample}`})`, async () => {
      const watched = await watchedContext(browser, { reducedMotion });
      if (missingResize) {
        // Fault injection for the canvas's measurement fallback: engines can miss a node notification.
        // Keep real container resize delivery and all real DOM layout; suppress only node notifications.
        await watched.context.addInitScript(() => {
          const NativeResizeObserver = window.ResizeObserver;
          window.ResizeObserver = class extends NativeResizeObserver {
            constructor(callback: ResizeObserverCallback) {
              super((entries, observer) => {
                const delivered = entries.filter((entry) => !entry.target.matches(".react-flow__node"));
                if (delivered.length > 0) callback(delivered, observer);
              });
            }
          };
        });
      }
      const page = await watched.context.newPage();
      const messages: string[] = [];
      page.on("console", (message) => { if (["warning", "error"].includes(message.type())) messages.push(message.text()); });
      try {
        const graph = await dev.api("/studio/v1/entries/router/graph");
        const ids = sorted(graph.edges.map((edge: { id: string }) => edge.id));
        expect(ids.length).toBeGreaterThan(0);
        await page.goto(dev.link);
        await page.waitForSelector(S.entriesHome);
        await openEntry(page, "router");
        // The fault-injection case first proves the fallback measured the initial graph. Other cases
        // start immediately: a person can submit as soon as the nodes/input appear.
        if (missingResize) await expect.poll(() => inventory(page), { timeout: 5000 }).toEqual(ids);
        await startRun(page, { question: "Edge inventory fixture" });
        await waitForRunStatus(page, "succeeded");
        await expect.poll(() => inventory(page), { timeout: 5000 }).toEqual(ids);
        const runId = new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get("run")!;
        const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
        const steps = run.checkpoints.filter((step: { phase: string }) => step.phase !== "finished");
        expect(steps).toHaveLength(4);
        await expect.poll(() => takenEdgeIds(page)).toEqual(sorted(steps[3].matchedEdgeIds));
        // The second checkpoint is route; selecting its card keeps the map at the latest run state.
        await page.locator(S.canvas).locator(S.node("route")).click();
        await expect.poll(() => page.locator(S.stepView).getAttribute("data-node-id")).toBe("route");
        await expect.poll(() => inventory(page), { timeout: 5000 }).toEqual(ids);
        await expect.poll(() => takenEdgeIds(page)).toEqual(sorted(steps[3].matchedEdgeIds));
        await page.keyboard.press("End");
        await expect.poll(() => page.locator(S.stepView).getAttribute("data-node-id")).toBe("fast");
        await expect.poll(() => inventory(page), { timeout: 5000 }).toEqual(ids);
        await expect.poll(() => takenEdgeIds(page)).toEqual(sorted(steps[3].matchedEdgeIds));
      } finally {
        const name = `${engine}-edges-${reducedMotion}-${sample}`;
        await page.screenshot({ path: path.join(artifactsDir(), `${name}.png`) });
        const state = await page.evaluate(() => ({
          url: location.hash,
          edges: [...document.querySelectorAll('[data-testid="studio-edge"]')].map((edge) => edge.outerHTML),
          nodes: [...document.querySelectorAll(".react-flow__node")].map((node) => ({
            id: node.getAttribute("data-id"), rect: node.getBoundingClientRect().toJSON(),
            style: node.getAttribute("style"), handles: [...node.querySelectorAll(".react-flow__handle")].map((handle) => ({
              rect: handle.getBoundingClientRect().toJSON(), html: handle.outerHTML
            }))
          }))
        }));
        writeFileSync(path.join(artifactsDir(), `${name}.json`), JSON.stringify({ messages, state }, null, 2));
        expect(watched.elsewhere).toEqual([]);
        expect(watched.violations).toEqual([]);
        expect(watched.errors).toEqual([]);
        await watched.context.close();
      }
    }, 60_000);
  }
});
