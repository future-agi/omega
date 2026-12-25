// A LangGraph graph in Python on the page, end to end against the BUILT `omega dev`: the map, the turn and a step's own page
// say after the end, and after a reload, what each step did, as they do while it runs. The graphs (python-graphs/graphs.py)
// call no outside model. It needs a Python environment with langgraph and langgraph-checkpoint-sqlite: LANGGRAPH_STATELESS_VENV.
import { cpSync, mkdirSync, symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  nodeStatuses,
  openEntry,
  STUDIO_SELECTORS as S,
  startRun,
  waitForRunStatus,
} from "../src/testing/page-objects.js";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  killAllDevServers,
  launchEngine,
  settledLook,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const VENV = process.env.LANGGRAPH_STATELESS_VENV ?? "";
const CLAIM = { claim: "C-307" };
const words = async (page: Page, testid: string) =>
  ((await page.locator(`[data-testid="${testid}"]`).last().textContent()) ?? "").replace(
    /\s+/gu,
    " ",
  );

describe.skipIf(VENV === "").each(e2eEngines())(
  "a graph in Python in %s (built omega dev)",
  (engine) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let page: Page;

    beforeAll(async () => {
      ws = await workspace(`python-graph-${engine}`);
      const project = path.join(ws.dir, "graphs");
      mkdirSync(project);
      cpSync(path.join(import.meta.dirname, "python-graphs"), project, { recursive: true });
      symlinkSync(VENV, path.join(project, ".venv"));
      dev = await startDev(project, ws.env);
      browser = await launchEngine(engine, ws.env);
      const { context } = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
      page = await context.newPage();
    }, 120_000);

    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    const open = async (graph: string) => {
      await page.goto("about:blank");
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, graph);
    };
    /** The same after the end and after a reload. */
    const both = async (what: () => Promise<void>) => {
      await what();
      await page.reload();
      await page.waitForSelector(S.flowNode);
      await what();
    };
    const statuses = (expected: Record<string, string>) =>
      expect.poll(() => nodeStatuses(page), { timeout: 10_000 }).toMatchObject(expected);
    const step = async (nodeId: string) => {
      await page.locator(`[data-node-id="${nodeId}"]`).first().click();
      await page.waitForSelector('[data-testid="step-view"]');
    };

    it("keeps each step done, with what it was given and returned", async () => {
      await open("straight");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "succeeded");
      await both(async () => {
        await statuses({
          __start__: "done",
          classify: "done",
          lookup: "done",
          estimate: "done",
          finish: "done",
          __end__: "done",
        });
        await expect.poll(() => words(page, "turn")).toContain("model calls not counted");
        expect(await words(page, "turn")).toContain("4 steps");
      });
      await settledLook(page);
      await page.screenshot({ path: path.join(artifactsDir(), `python-graph-${engine}.png`) });
      await step("classify");
      await expect.poll(() => words(page, "step-did")).toContain("water damage");
      expect(await words(page, "step-given")).toContain("claim: C-307");
    }, 90_000);

    it("counts a step that ran three times three times", async () => {
      await open("loop");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "succeeded");
      await both(async () => {
        await statuses({ draft: "done", check: "done", finish: "done" });
        await expect
          .poll(() => page.locator('[data-node-id="draft"]').first().textContent())
          .toContain("×3");
        expect(await words(page, "turn")).toContain("7 steps");
      });
      await step("check");
      await expect.poll(() => words(page, "step-did")).toContain("checked 3");
    }, 90_000);

    it("says which step failed and why, and leaves the steps after it not run", async () => {
      await open("fails");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "failed");
      await both(() =>
        statuses({
          __start__: "done",
          classify: "done",
          boom: "failed",
          finish: "not-run",
          __end__: "not-run",
        }),
      );
      await step("boom");
      await expect
        .poll(() => words(page, "step-did-error"))
        .toContain("The policy service answered 503");
      expect(await words(page, "step-given")).toContain("water damage");
    }, 90_000);

    it("waits for a person at its step, and goes on from there", async () => {
      await open("asks");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "waiting");
      await both(() => statuses({ classify: "done", approve: "waiting", finish: "not-run" }));
      await step("approve");
      expect(await words(page, "step-did")).toContain("it waits for you");
      const run = /run=([^&]+)/u.exec(page.url())![1]!;
      const { interrupts } = await dev.api<{ interrupts: Array<{ id: string }> }>(
        `/studio/v1/interrupts?runId=${run}`,
      );
      await dev.api(`/studio/v1/interrupts/${encodeURIComponent(interrupts[0]!.id)}/resolve`, {
        decision: "answer",
        answer: "yes",
      });
      await waitForRunStatus(page, "succeeded");
      await both(() =>
        statuses({ classify: "done", approve: "done", finish: "done", __end__: "done" }),
      );
      await step("approve");
      await expect.poll(() => words(page, "step-did")).toContain("person said yes");
    }, 90_000);

    it("shows a finished step while the next one runs, and what a stop cut off", async () => {
      await open("slow");
      await startRun(page, CLAIM);
      await statuses({ classify: "done", wait_long: "running", finish: "not-run" });
      await step("classify");
      await expect.poll(() => words(page, "step-did")).toContain("water damage");
      await page.getByRole("button", { name: "Stop", exact: true }).first().click();
      await waitForRunStatus(page, "cancelled");
      await both(() =>
        statuses({
          classify: "done",
          wait_long: "cancelled",
          finish: "not-run",
          __end__: "not-run",
        }),
      );
    }, 90_000);

    it("tells a step named agent from the graph as a whole", async () => {
      await open("named_agent");
      await startRun(page, { messages: [{ type: "human", content: "Where is my refund?" }] });
      await waitForRunStatus(page, "succeeded");
      await both(async () => {
        await statuses({ agent: "done", polish: "done" });
        expect(await words(page, "turn")).toContain("2 steps");
      });
    }, 90_000);
  },
);
