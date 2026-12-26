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
    /** The story's row of one run of a node. */
    const openSteps = async () => {
      const toggle = page.locator('[data-testid="steps-toggle"]').first();
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    };
    const row = async (nodeId: string, nth: number) => {
      await openSteps();
      await page
        .locator(`[data-testid="step-row"][data-step-node="${nodeId}"] .step-main`)
        .nth(nth - 1)
        .click();
      await page.waitForSelector('[data-testid="step-view"]');
    };
    const closeStep = async () => {
      await page.keyboard.press("Escape");
      await page.waitForSelector('[data-testid="step-view"]', { state: "detached" });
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
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(artifactsDir(), `python-graph-${engine}.png`) });
      await step("classify");
      await expect.poll(() => words(page, "step-did")).toContain("water damage");
      expect(await words(page, "step-given")).toContain("claim: C-307");
    }, 90_000);

    it("counts a step that ran three times three times, and opens each pass from its own row", async () => {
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
      for (const pass of [1, 2, 3]) {
        await row("check", pass);
        await both(async () => {
          await expect.poll(() => words(page, "step-did")).toContain(`checked ${pass}`);
          expect(await words(page, "step-given")).toContain(`round: ${pass}`);
          expect(await words(page, "step-view-meta")).toContain(`run ${pass} of 3`);
        });
        await closeStep();
      }
    }, 90_000);

    it("counts runs of one node that went on at once, each with its own values", async () => {
      await open("fan_out");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "succeeded");
      await both(async () => {
        await expect.poll(() => words(page, "turn")).toContain("6 steps");
        await expect
          .poll(() => page.locator('[data-node-id="inspect"]').first().textContent())
          .toContain("×4");
      });
      await row("inspect", 1);
      await expect.poll(() => words(page, "step-did")).toContain("kitchen inspected");
      expect(await words(page, "step-given")).toContain("room: kitchen");
    }, 90_000);

    it("says that a value was too long to be kept, never that it was empty", async () => {
      await open("long_value");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "succeeded");
      await both(() => statuses({ long_report: "done", estimate: "done" }));
      await step("long_report");
      await expect
        .poll(() => words(page, "step-did"))
        .toContain("What it returned is not kept: it was too long.");
      expect(await words(page, "step-given")).toContain("claim: C-307");
      await closeStep();
      await step("estimate");
      await expect
        .poll(() => words(page, "step-given-not-kept"))
        .toContain("What it was given is not kept: it was too long.");
      expect(await words(page, "step-did")).toContain("420");
    }, 90_000);

    it("keeps the passes apart when one of them is too long to be kept", async () => {
      await open("long_pass");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "succeeded");
      const pass = async (nodeId: string, nth: number, given: RegExp, returned: RegExp) => {
        await row(nodeId, nth);
        await both(async () => {
          await expect.poll(() => words(page, "step-did")).toMatch(returned);
          await expect.poll(() => words(page, "step-why")).toMatch(given);
          await expect.poll(() => words(page, "step-view-meta")).toContain(`run ${nth} of 3`);
        });
        await closeStep();
      };
      await pass("write", 1, /claim: C-307/u, /page 1/u);
      await pass("write", 2, /page 1/u, /What it returned is not kept: it was too long/u);
      // The second reading was given the long page and returned it: nothing of its task was stored.
      await pass(
        "read",
        2,
        /What it was given is not kept: it was too long/u,
        /What it returned is not kept: it was too long/u,
      );
      await pass("write", 3, /What it was given is not kept: it was too long/u, /page 3/u);
      await pass("read", 3, /page 3/u, /page 3/u);
    }, 120_000);

    it("says that nothing is kept where content capture is off", async () => {
      const project = path.join(ws.dir, "graphs-off");
      mkdirSync(project);
      cpSync(path.join(import.meta.dirname, "python-graphs"), project, { recursive: true });
      symlinkSync(VENV, path.join(project, ".venv"));
      const off = await startDev(project, ws.env, 0, ["--content-lane=off"]);
      await page.goto("about:blank");
      await page.goto(off.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "straight");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "succeeded");
      await both(() => statuses({ classify: "done", finish: "done" }));
      await step("classify");
      await expect.poll(() => words(page, "step-did")).toContain("content capture is off");
      expect(await words(page, "step-given-not-kept")).toContain("content capture is off");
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
        .toContain("ValueError: The policy service answered 503");
      expect(await words(page, "step-given")).toContain("water damage");
    }, 90_000);

    it("names the step that failed, not one that was cut off with it, and says why", async () => {
      const WHY = "ValueError: The policy service answered 503";
      await open("two_ways");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "failed");
      await both(async () => {
        await statuses({
          classify: "done",
          breaks: "failed",
          waits: "cancelled",
          finish: "not-run",
        });
        await expect.poll(() => words(page, "failure-card")).toContain("breaks failed");
        expect(await words(page, "failure-card")).toContain(WHY);
        expect(await words(page, "run-started")).toContain(WHY);
      });
      await open("fan_break");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "failed");
      await both(async () => {
        await statuses({ split: "done", inspect: "failed", finish: "not-run" });
        await expect.poll(() => words(page, "failure-card")).toContain("inspect failed");
        expect(await words(page, "failure-card")).toContain(WHY);
        expect(await words(page, "turn")).not.toContain("cancelled on request");
      });
    }, 120_000);

    it("waits for a person at its step, and goes on from there", async () => {
      await open("asks");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "waiting");
      await both(() => statuses({ classify: "done", approve: "waiting", finish: "not-run" }));
      expect(await words(page, "turn")).toContain("approve needs an answer");
      expect(await words(page, "turn")).not.toContain("Agent needs");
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

    it("runs only the one that asked again after its answer, of several that went on at once", async () => {
      await open("fan_ask");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "waiting");
      await both(async () => {
        await statuses({ split: "done", inspect: "waiting", finish: "not-run" });
        await expect.poll(() => words(page, "turn")).toContain("4 steps");
      });
      const run = /run=([^&]+)/u.exec(page.url())![1]!;
      const { interrupts } = await dev.api<{ interrupts: Array<{ id: string }> }>(
        `/studio/v1/interrupts?runId=${run}`,
      );
      await dev.api(`/studio/v1/interrupts/${encodeURIComponent(interrupts[0]!.id)}/resolve`, {
        decision: "answer",
        answer: "yes",
      });
      await waitForRunStatus(page, "succeeded");
      await both(async () => {
        await statuses({ inspect: "done", finish: "done" });
        // The run that waited and the one after its answer are one step, as with Omega's own workflows.
        await expect.poll(() => words(page, "turn")).toContain("5 steps");
        await expect
          .poll(() => page.locator('[data-node-id="inspect"]').first().textContent())
          .toContain("×3");
      });
      // The answer stands before the run that got it, the last of the three.
      await row("inspect", 4);
      await expect.poll(() => words(page, "step-did")).toContain("attic: yes");
    }, 90_000);

    it("shows a finished step while the next one runs, and what a stop cut off", async () => {
      await open("slow");
      await startRun(page, CLAIM);
      await statuses({
        __start__: "done",
        classify: "done",
        wait_long: "running",
        finish: "not-run",
      });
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

    it("keeps a pass open that was opened while the run went on", async () => {
      await open("slow_loop");
      await startRun(page, CLAIM);
      await statuses({ check: "done", wait_short: "running" });
      // Both passes stand in the turn: the newest one has no address of its own while the run goes on.
      await openSteps();
      await expect
        .poll(() => page.locator('[data-testid="step-row"][data-step-node="check"]').count())
        .toBe(2);
      await row("check", 1);
      const first = async () => {
        await expect.poll(() => words(page, "step-did")).toContain("checked 1");
        await expect.poll(() => words(page, "step-view-meta")).toContain("run 1 of 2");
      };
      await first();
      await waitForRunStatus(page, "succeeded");
      await both(first);
    }, 90_000);

    it("names each saved point by its step with what the graph held there, and keeps History open for the next turn", async () => {
      await open("straight");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "succeeded");
      await page.getByTestId("map-history-tab").click();
      const points = page.locator('[data-testid="thread-history-checkpoint"]');
      const titles = async () =>
        (await points.locator(".history-point-title").allInnerTexts()).map((title) =>
          title.replace(/\s+/gu, " "),
        );
      await expect
        .poll(titles, { timeout: 15_000 })
        .toEqual([
          "Finished · claim = C-307",
          'Step 5 of 5 · After finish · answer: "C-307: water damage, 420 euros"',
          "Step 4 of 5 · After estimate, lookup · cost: 420",
          'Step 3 of 5 · After classify · kind: "water damage"',
          'Step 2 of 5 · After the input · claim: "C-307"',
          "Step 1 of 5 · At the start",
        ]);
      await points.nth(2).locator("summary").click();
      const fields = async () => (await points.nth(2).innerText()).replace(/\s+/gu, " ");
      await expect.poll(fields).toContain("cost 420");
      expect(await fields()).toContain("policy for water damage");
      expect(await fields()).not.toContain("sdkCheckpoint");
      expect(await fields()).toContain("Checkpoint Step 4");
      // The map beside it says what was done by then.
      await statuses({
        __start__: "done",
        classify: "done",
        lookup: "done",
        estimate: "done",
        finish: "not-run",
      });
      await page.screenshot({
        path: path.join(artifactsDir(), `python-history-${engine}.png`),
      });
      await startRun(page, { claim: "C-308" });
      await waitForRunStatus(page, "succeeded");
      await expect.poll(async () => (await titles()).length, { timeout: 15_000 }).toBe(12);
      expect((await titles())[4]).toContain("C-308");
    }, 90_000);

    it("changes what a nested graph holds while it waits, and says that it asks again", async () => {
      await open("nested_ask");
      await startRun(page, CLAIM);
      await waitForRunStatus(page, "waiting");
      const waiting = /run=([^&]+)/u.exec(page.url())![1]!;
      await page.getByTestId("map-history-tab").click();
      const inside = page.getByTestId("thread-history-subgraphs").first();
      if (!(await inside.isVisible())) await page.locator(".history-point summary").first().click();
      await inside.click();
      const sheet = page.getByTestId("nested-state-sheet");
      const change = async (values: string) => {
        await sheet.getByTestId("subgraph-edit-state").click();
        const box = sheet.locator("textarea, .cm-content").first();
        await box.click();
        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.insertText(values);
        await sheet.getByTestId("subgraph-save").click();
      };
      // A name that the graph does not have is refused with those it has, and blocks nothing.
      await change('{"rebate": 150}');
      await expect
        .poll(() => sheet.innerText(), { timeout: 15_000 })
        .toContain("This nested graph has no such field. It has: price, discount, said.");
      await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
      for (const discount of ["100", "150"]) {
        await change(`{"discount": ${discount}}`);
        await expect
          .poll(() => sheet.getByTestId("subgraph-list").innerText(), { timeout: 15_000 })
          .toContain(discount);
        expect(await words(page, "subgraph-saved")).toContain("asks once more with the new values");
      }
      await page.screenshot({
        path: path.join(artifactsDir(), `nested-edit-saved-${engine}.png`),
      });
      // The page stays with the question.
      expect(page.url()).toContain(waiting);
      await sheet.getByTestId("nested-state-close").click();
      const answer = async (asked: string) => {
        const questions = async () =>
          (
            await dev.api<{ interrupts: { id: string; input: { question: string } }[] }>(
              `/studio/v1/interrupts?runId=${waiting}`,
            )
          ).interrupts;
        await expect
          .poll(async () => (await questions())[0]?.input.question, { timeout: 15_000 })
          .toBe(asked);
        await dev.api(
          `/studio/v1/interrupts/${encodeURIComponent((await questions())[0]!.id)}/resolve`,
          { decision: "answer", answer: "yes" },
        );
      };
      await answer("Offer 1000 minus 0?");
      await answer("Offer 1000 minus 150?");
      await waitForRunStatus(page, "succeeded");
      expect(page.url()).toContain(waiting);
      expect(JSON.stringify(await dev.api(`/studio/v1/runs/${waiting}`))).toContain('"price":850');
    }, 120_000);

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
