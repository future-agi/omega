// Lane S2-GRAPH live check through Studio's UI (STUDIO-10X §14: Live mode per slice, through Studio), labelled live: the
// shipped Draft and review sample on the BUILT `omega dev`, its house model swapped in a temp copy only for
// openrouter:google/gemini-3.5-flash (Vertex is held; the shipped sample is unchanged). It runs only where
// STUDIO_E2E_LIVE_OPENROUTER=1 and OPENROUTER_API_KEY are set on the machine that runs it, which is never a cloud VM
// (keys never leave the Mac); everywhere else it is skipped and proves nothing. Proved when it runs: the run is started
// from Studio's run form and ends (published, or handed to an editor after three passes); the map then shows the loop's
// three steps with ×N for the passes the run took, the steps of the branch taken done, and every pill, the loop's and
// the conditions', wholly visible with its words whole. Shots at 1440, light and dark.

import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nodeStatuses, openEntry, startRun } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type EngineName } from "./harness.js";
import { samplesWorkspace } from "./l5-support.js";
import { evidence, layoutSettled, pillReport } from "./s2-graph.js";
import { drawnEdges, mapCards } from "./u3-map.js";

const KEY = process.env.STUDIO_E2E_LIVE_OPENROUTER === "1" ? process.env.OPENROUTER_API_KEY : undefined;
const LIVE = KEY !== undefined && KEY !== "";
const MODEL = "openrouter:google/gemini-3.5-flash";
const BRIEF = "Announce that Acme now opens on Saturdays and Sundays, 10:00 to 16:00, from 1 November";

/**
 * The samples' house model in the temp copy only: the live model, declared as the agents' model (so Studio's run form
 * finds its key, OPENROUTER_API_KEY, and asks for no Vertex credentials) and built on the first call from the environment.
 */
const LIVE_HOUSE_MODEL = `// Verification only (lane S2-GRAPH live e2e): the samples' house model swapped for ${MODEL} in this temp copy.
import { createProviderFromModel } from "@omega/core";
export const HOUSE_MODEL = ${JSON.stringify(MODEL)};
export function houseModel() {
  let real;
  const provider = () => (real ??= createProviderFromModel(${JSON.stringify(MODEL)}, { env: { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY } }));
  return { id: HOUSE_MODEL, supports: ["text"], generate: (request) => provider().generate(request) };
}
`;

describe.each(e2eEngines())(`S2-GRAPH live in %s (built omega dev, ${MODEL})`, (engine: EngineName) => {
  it.runIf(LIVE)("Draft and review from Studio's run form: the loop runs live, the map counts its passes, every pill whole", async () => {
    const ws = await samplesWorkspace(`s2-graph-live-${engine}`);
    writeFileSync(path.join(ws.project, "entries", "house-model.ts"), LIVE_HOUSE_MODEL);
    const dev = await startDev(ws.project, { ...ws.env, OPENROUTER_API_KEY: KEY });
    const browser = await launchEngine(engine, ws.env);
    try {
      const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector('[data-testid="entries-home"]');
      await openEntry(page, "draft-review");
      await startRun(page, { brief: BRIEF });
      // The turn the run form started says how it ended (its run line is the run's status); a miss records what it said.
      const ended = await page.waitForFunction(() => {
        const turn = document.querySelector<HTMLElement>('[data-testid="turn"]:last-of-type');
        const status = turn?.dataset.status ?? "";
        return ["succeeded", "failed", "cancelled", "interrupted"].includes(status) ? { status, runId: turn?.dataset.runId ?? "" } : false;
      }, undefined, { timeout: 240_000, polling: 500 }).then((handle) => handle.jsonValue() as Promise<{ status: string; runId: string }>, async (error: unknown) => {
        await page.screenshot({ path: evidence(`${engine}-live-draft-review-miss.png`) });
        throw error;
      });
      expect(ended.status, "the live run ended").toBe("succeeded");
      const runId = ended.runId;
      const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`) as { steps: Array<{ nodeId: string; status: string }>; output: unknown };
      const passes = run.steps.filter((step) => step.nodeId === "write").length;
      const branch = run.steps.some((step) => step.nodeId === "publish") ? "publish" : "editor";
      await drawnEdges(page, 9, 30_000);
      await layoutSettled(page);
      const cards = await mapCards(page);
      const repeats = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll<HTMLElement>('[data-testid="studio-node"]')]
        .map((card) => [card.dataset.nodeId!, card.querySelector('[data-testid="node-repeat"]')?.textContent ?? null])));
      const shots: Record<string, unknown> = {};
      for (const theme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.waitForTimeout(150);
        shots[theme] = await pillReport(page);
        await page.screenshot({ path: evidence(`${engine}-live-draft-review-1440-${theme}.png`), caret: "initial" });
      }
      // The record names the model and what ran; no key is in it.
      writeFileSync(evidence(`${engine}-live-draft-review.json`), JSON.stringify({
        label: "live", model: MODEL, runId, passes, branch, statuses: await nodeStatuses(page), repeats, output: run.output, pills: shots
      }, null, 2));
      expect(passes, "the writer ran at least once and at most three times").toBeGreaterThanOrEqual(1);
      expect(passes).toBeLessThanOrEqual(3);
      expect(cards[branch]?.status, `the branch taken (${branch}) is done`).toBe("done");
      for (const id of ["write", "review", "verdict"]) expect(repeats[id], `${id} says how often it ran`).toBe(passes > 1 ? `×${passes}` : null);
      for (const theme of ["light", "dark"] as const) {
        const report = shots[theme] as Awaited<ReturnType<typeof pillReport>>;
        expect(report.map((pill) => ({ edge: pill.edge, visible: pill.visible, onCards: pill.onCards, cut: pill.cut })), `every pill whole (${theme})`)
          .toEqual(report.map((pill) => ({ edge: pill.edge, visible: 1, onCards: [], cut: false })));
        expect(report.find((pill) => pill.edge === "revise")?.ceilingWhole, `the loop's ceiling whole (${theme})`).toBe(true);
      }
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    } finally {
      await browser.close();
      killAllDevServers();
    }
  }, 300_000);
});
