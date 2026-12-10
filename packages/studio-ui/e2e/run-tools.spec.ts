// Real saved runs, state and stream payloads from built omega dev; the router's function model is deterministic.
// Every case creates its own thread and browser context. Browser requests stay on loopback.

import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioHistoryPage, StudioRunView, StudioThread, StudioValuesData } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S, turnAction } from "../src/testing/page-objects.js";
import { launchEngine, startDev, watchedContext, workspace, type DevServer } from "./harness.js";

type FinishedRun = {
  readonly page: Page;
  readonly thread: StudioThread;
  readonly run: StudioRunView;
};

const runIdOf = (page: Page): string => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const node = (id: string): string => `[data-testid="studio-node"][data-node-id="${id}"]`;
const QUESTION = "Show the saved router state.";

describe("Run inspection tools in Chromium (built omega dev; deterministic function model)", () => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace("run-tools-chromium");
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine("chromium", ws.env);
  }, 120_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function withFinishedRun(width: number, check: (fixture: FinishedRun) => Promise<void>): Promise<void> {
    const watched = await watchedContext(browser, { viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: "reduce" });
    try {
      const thread = await dev.api<StudioThread>("/studio/v1/threads", { entryId: "router" });
      const run = await dev.api<StudioRunView>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, { input: { question: QUESTION } });
      expect(run.status).toBe("succeeded");
      expect(run.threadId).toBe(thread.id);
      const page = await watched.context.newPage();
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.evaluate((target) => { window.location.hash = target; },
        `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await page.locator(`[data-testid="turn"][data-run-id="${run.id}"][data-status="succeeded"]`).waitFor({ timeout: 30_000 });
      await check({ page, thread, run });
    } finally {
      try {
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
      } finally {
        await watched.context.close();
      }
    }
  }

  it("lists thread checkpoints newest first with their run ids and expands the saved state", async () => {
    await withFinishedRun(1440, async ({ page, thread, run }) => {
      await turnAction(page, "thread-history");
      const drawer = page.getByRole("dialog", { name: "Thread state history", exact: true });
      await drawer.waitFor();
      expect(await drawer.getAttribute("aria-modal")).toBe("true");

      // Read the real history route from the browser's origin, with the same page size as the drawer.
      const history = await page.evaluate(async ({ route, token }) => {
        const response = await fetch(route, { headers: { authorization: `Bearer ${token}` } });
        if (!response.ok) throw new Error(`Thread history returned HTTP ${response.status}`);
        return await response.json() as StudioHistoryPage;
      }, { route: `/studio/v1/threads/${encodeURIComponent(thread.id)}/history?limit=20`, token: dev.token });
      expect(history.order).toBe("newest_first");
      expect(history.items.length).toBeGreaterThan(0);
      expect(history.items.map((item) => item.checkpoint.id)).toEqual([...run.checkpoints].reverse().slice(0, 20).map((checkpoint) => checkpoint.id));
      expect(history.items.every((item) => item.runId === run.id && item.threadId === thread.id)).toBe(true);

      const checkpoints = drawer.getByTestId("thread-history-checkpoint");
      await expect.poll(() => checkpoints.count()).toBe(history.items.length);
      const summaries = (await checkpoints.locator("summary").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
      // Each summary leads with the saved point's title: its step ("After Route", "Finished") and the turn's own input
      // (" · question = …"), else a field's short value (" · <field>: <short value>"); then the turn and the time ("Turn 1 · 9:23 AM (just now)"), then "Next:" when it
      // records what runs next (or that the run ends after this step).
      const nodeIds = (value: unknown): readonly string[] | undefined =>
        Array.isArray(value) && value.every((id) => typeof id === "string" && id.trim() !== "") ? value as string[] : undefined;
      const human = (id: string): string => { const words = id.replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim(); return words.charAt(0).toUpperCase() + words.slice(1); };
      expect(summaries).toHaveLength(history.items.length);
      history.items.forEach(({ checkpoint, runId }, index) => {
        const summary = summaries[index]!;
        expect(summary, "no raw run id, ISO time or superstep wording in a row").not.toMatch(/superstep|workflow_run_|\d{4}-\d{2}-\d{2}T/);
        const completed = nodeIds(checkpoint.completedNodeIds), next = nodeIds(checkpoint.nextNodeIds);
        // The step names the nodes this checkpoint finished beyond the run's previous (older) checkpoint.
        const older = history.items.slice(index + 1).find((other) => other.runId === runId);
        const olderCompleted = older === undefined ? undefined : nodeIds(older.checkpoint.completedNodeIds);
        const fresh = completed === undefined || olderCompleted === undefined ? completed :
          completed.filter((id) => !olderCompleted.includes(id)).length > 0 ? completed.filter((id) => !olderCompleted.includes(id)) : completed;
        const done = (fresh ?? []).map(human).join(", ");
        const step = checkpoint.phase === "finished" ? "Finished" : checkpoint.phase === "waiting" ? "Waiting" :
          checkpoint.phase === "failed" ? (done === "" ? "Failed" : `Failed after ${done}`) :
          checkpoint.superstep < 0 ? "At the start" : done === "" ? "Saved" : `After ${done}`;
        const turnAt = summary.indexOf(" Turn 1 · ");
        expect(turnAt, summary).toBeGreaterThan(0);
        const title = summary.slice(0, turnAt);
        if (title !== step) {
          expect(title.startsWith(`${step} · `), summary).toBe(true);
          const field = title.slice(`${step} · `.length);
          const saved = checkpoint.state as Record<string, unknown>;
          // The turn's own input, as "question = Show the saved router state." (never a count of items or fields).
          expect(field, summary).not.toMatch(/\b\d+ (items?|fields?)\b/);
          const input = saved.input;
          if (input !== null && typeof input === "object" && !Array.isArray(input)) {
            const first = Object.entries(input).find(([, value]) => typeof value === "string" || typeof value === "number" || typeof value === "boolean");
            expect(first, summary).toBeDefined();
            expect(field.startsWith(`${first![0]} = ${String(first![1]).slice(0, 29)}`), summary).toBe(true);
          } else if (typeof input === "string") {
            expect(field.startsWith(`"${input.trim().slice(0, 37)}`), summary).toBe(true);
          } else {
            const key = field.slice(0, field.indexOf(": "));
            expect(field.indexOf(": "), summary).toBeGreaterThan(0);
            expect(key.startsWith("_"), summary).toBe(false);
            expect(Object.keys(saved), summary).toContain(key);
          }
        }
        expect(summary.includes("Next:"), summary).toBe(next !== undefined && (next.length > 0 || checkpoint.phase === "after_superstep"));
        if (next !== undefined && next.length > 0) expect(summary.toLowerCase()).toContain(`next: ${next.join(", ").toLowerCase()}`);
      });
      expect(summaries.some((summary) => /^After [A-Z]/.test(summary)), "a finished run's history names the step each checkpoint follows").toBe(true);
      // The run id stays out of sight (Copy id inside each row's details copies it), so no row shows it.
      expect(await checkpoints.getByTestId("thread-history-copy-id").count()).toBe(history.items.length);
      expect((await checkpoints.evaluateAll((rows) => rows.map((row) => (row as HTMLElement).innerText))).join("\n")).not.toContain(run.id);

      const newest = checkpoints.first();
      expect(await newest.evaluate((element) => element.hasAttribute("open"))).toBe(false);
      expect(await newest.locator("pre").isVisible()).toBe(false);
      await newest.locator("summary").click();
      // The saved state reads as labelled fields; its raw JSON is behind Raw.
      expect(await newest.getByTestId("thread-history-raw-value").isVisible()).toBe(false);
      await newest.getByTestId("thread-history-raw").click();
      await newest.locator("pre").waitFor();
      expect(await newest.evaluate((element) => element.hasAttribute("open"))).toBe(true);
      const state: unknown = JSON.parse(await newest.locator("pre").innerText());
      expect(state).toEqual(history.items[0]!.checkpoint.state);
    });
  }, 90_000);

  it("matches each saved point's run, step, phase, timestamp and next node to the API", async () => {
    await withFinishedRun(1440, async ({ page, thread }) => {
      const history = await dev.api<StudioHistoryPage>(`/studio/v1/threads/${encodeURIComponent(thread.id)}/history?limit=20`);
      await turnAction(page, "thread-history");
      const rows = page.getByRole("dialog", { name: "Thread state history", exact: true }).getByTestId("thread-history-checkpoint");
      expect(history.items.length).toBeGreaterThan(0);
      await expect.poll(() => rows.count()).toBe(history.items.length);
      const names: Readonly<Record<string, string>> = { input: "Input", route: "Route", fast: "Fast lane", slow: "Slow lane", final: "Final" };
      for (const [index, { checkpoint, runId }] of history.items.entries()) {
        const row = rows.nth(index);
        await row.locator("summary").click();
        await row.and(page.locator("details[open]")).locator(".history-point-body").waitFor({ state: "visible", timeout: 10_000 });
        const field = (label: string) => row.locator(".history-fields dt").filter({ hasText: new RegExp(`^${label}$`) }).locator("+ dd");
        expect(await field("Run id").locator("code").allTextContents()).toEqual([runId]);
        const step = checkpoint.superstep < 0 ? "Before the first step" : `Step ${checkpoint.superstep + 1}`;
        expect(await field("Checkpoint").allTextContents()).toEqual([`${step} · ${checkpoint.phase.replaceAll("_", " ")}`]);
        expect(await field("Saved at").locator("time").allTextContents()).toEqual([checkpoint.createdAt]);
        expect(await field("Saved at").locator("time").getAttribute("datetime")).toBe(checkpoint.createdAt);
        const next = checkpoint.nextNodeIds.map((node) => names[node] ?? node);
        const expected = next.length > 0 ? next.join(", ") : checkpoint.phase === "after_superstep" ? "nothing (the run ends here)" : "None";
        await expect.poll(() => field("Next node").allTextContents(), { timeout: 10_000 }).toEqual([expected]);
      }
    });
  }, 90_000);

  it("reruns the whole turn from its first step and keeps checkpoint replay on a later step", async () => {
    await withFinishedRun(1440, async ({ page, thread, run }) => {
      const input = run.steps.find((step) => step.nodeId === "input");
      expect(input).toBeDefined();
      expect(run.checkpoints.some((checkpoint) => checkpoint.superstep < input!.superstep && checkpoint.nextNodeIds.includes("input")),
        "the first step has no earlier replay checkpoint").toBe(false);

      // Input is on the map; the story's step list deliberately omits input and output nodes.
      await page.locator(node("input")).click();
      const firstStep = page.locator(`${S.stepView}[data-node-id="input"]`);
      await firstStep.waitFor();
      await firstStep.locator(S.stepMenu).click();
      const again = firstStep.getByRole("menuitem", { name: "Run again from the beginning", exact: true });
      await again.waitFor();
      expect(await again.getAttribute("data-testid")).toBe("step-run-again");
      expect(await again.getAttribute("aria-describedby")).toBe("step-run-again-description");
      expect(await again.evaluate((element) => element.nextElementSibling?.id)).toBe("step-run-again-description");
      const explanation = firstStep.locator("#step-run-again-description");
      expect(await explanation.isVisible()).toBe(true);
      expect((await explanation.innerText()).replace(/\s+/g, " ").trim())
        .toBe("Reruns the whole turn from its stored input, including every entry node, not just this step. Any side effects happen again.");
      expect(await firstStep.getByRole("menuitem", { name: "Replay from here", exact: true }).count()).toBe(0);

      await again.click();
      await page.waitForFunction((previous) => {
        const current = new URLSearchParams(location.hash.split("?")[1] ?? "").get("run");
        return current !== null && current !== "" && current !== previous;
      }, run.id);
      const againId = runIdOf(page);
      const turn = page.locator(`[data-testid="turn"][data-run-id="${againId}"][data-status="succeeded"]`);
      await turn.waitFor({ timeout: 30_000 });
      expect(await page.getByTestId("turn").count()).toBe(1);
      expect(await turn.getAttribute("data-turn")).toBe("1");
      expect(await turn.getAttribute("data-version")).toBe("2");
      expect(await turn.getByTestId("turn-versions").innerText()).toContain("Branch 2 of 2");
      const rerun = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(againId)}`);
      expect(rerun.threadId).toBe(thread.id);
      expect(rerun.lineage).toMatchObject({ relation: "replay", parentRunId: run.id, parentCheckpointId: null, parentStep: null });
      expect(rerun.policy).toMatchObject({ rerunOf: run.id });
      expect(rerun.steps.find((step) => step.nodeId === "input")?.input).toEqual(input!.input);
      const updatedThread = await dev.api<StudioThread>(`/studio/v1/threads/${encodeURIComponent(thread.id)}`);
      expect(updatedThread.runs.map((item) => item.id)).toEqual([run.id, againId]);

      await page.locator(node("route")).click();
      const laterStep = page.locator(`${S.stepView}[data-node-id="route"]`);
      await laterStep.waitFor();
      await laterStep.locator(S.stepMenu).click();
      await laterStep.getByRole("menuitem", { name: "Replay from here", exact: true }).waitFor();
      expect(await laterStep.getByTestId("step-run-again").count()).toBe(0);
      expect(await laterStep.locator("#step-run-again-description").count()).toBe(0);
    });
  }, 120_000);

  it("keeps values payloads collapsed until expanded and shows the run's saved state as JSON", async () => {
    await withFinishedRun(1440, async ({ page, run }) => {
      // A workflow turn's menu is the way in: the workflow screen has no run menu of its own.
      await turnAction(page, "events");
      const drawer = page.getByTestId("events-drawer");
      await drawer.waitFor();
      const values = drawer.getByRole("button", { name: "values", exact: true });
      expect(await values.getAttribute("aria-pressed")).toBe("false");
      await values.click();
      await drawer.getByRole("button", { name: "events", exact: true }).click();
      await expect.poll(() => values.getAttribute("aria-pressed")).toBe("true");
      await expect.poll(() => drawer.getAttribute("data-state"), { timeout: 30_000 }).toBe("ended");
      const rows = drawer.locator('[data-testid="event-row"][data-mode="values"]');
      await expect.poll(() => rows.count()).toBeGreaterThan(0);
      expect(await drawer.getByTestId("event-row").count()).toBe(await rows.count());
      expect(await drawer.getByTestId("event-payload").count()).toBe(0);
      expect(await rows.getByTestId("event-payload-toggle").evaluateAll((buttons) => buttons.every((button) => button.getAttribute("aria-expanded") === "false"))).toBe(true);

      const row = rows.last();
      const toggle = row.getByRole("button", { name: "Payload", exact: true });
      await toggle.click();
      const payload = row.getByTestId("event-payload");
      await payload.waitFor();
      expect(await toggle.getAttribute("aria-expanded")).toBe("true");
      const shown = JSON.parse(await payload.innerText()) as StudioValuesData;
      const saved = run.checkpoints.find((checkpoint) => checkpoint.id === shown.checkpointId);
      expect(saved).toBeDefined();
      expect(shown.superstep).toBe(saved!.superstep);
      expect(shown.values).toEqual(saved!.state);
      expect(shown.values).toHaveProperty("nodes");
      expect(await payload.innerText()).toContain('"nodes"');
      await toggle.click();
      await payload.waitFor({ state: "detached" });
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
    });
  }, 90_000);

  it("opens Memory from a workflow turn's menu for the run it shows", async () => {
    await withFinishedRun(1440, async ({ page }) => {
      await turnAction(page, "memory");
      const drawer = page.getByRole("dialog", { name: "Memory", exact: true });
      await drawer.waitFor();
      // The drawer's frame is there while its code loads: wait for the loaded drawer.
      await page.locator('[data-testid="memory-drawer"]').waitFor();
      expect(await drawer.getAttribute("data-testid")).toBe("memory-drawer");
      expect(await drawer.innerText()).toContain("Current memory, not a saved-point snapshot.");
    });
  }, 90_000);

  it("moves focus from the story into the checkpoint drawer at 390px instead of the map's way back", async () => {
    await withFinishedRun(390, async ({ page, run }) => {
      expect(await page.getByTestId("story").isVisible()).toBe(true);
      expect(await page.getByTestId("map-pane").isVisible()).toBe(false);
      const compare = run.checkpoints.length >= 2;
      await turnAction(page, compare ? "compare-checkpoints" : "thread-history");
      const drawer = page.getByRole("dialog", { name: compare ? "Compare saved points" : "Thread state history", exact: true });
      await drawer.waitFor();
      expect(await drawer.getAttribute("aria-modal")).toBe("true");
      if (compare) await drawer.getByTestId("compare-from-checkpoint").waitFor();
      else await drawer.getByTestId("thread-history-checkpoint").first().waitFor();

      // Let the newly visible map pane and drawer finish their focus effects without moving focus in the test.
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      expect(await drawer.evaluate((element) => element.contains(document.activeElement)), "focus belongs to the open dialog").toBe(true);
      expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).not.toBe("map-open");
      await page.keyboard.press("Tab");
      expect(await drawer.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Shift+Tab");
      expect(await drawer.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    });
  }, 90_000);
});
