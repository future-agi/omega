// W8: time travel on Omega Studio's page, end to end in Chromium, Firefox and WebKit (Playwright 1.60.0) against the
// BUILT `omega dev` and the fixture project (function models, deterministic; router's model answers {"route":"fast"}).
//  1. FORK-A through the side panel: route's story row opens its panel, whose "Edit output and fork" opens the takeover; the lazily loaded editor holds route's
//     output (no CSP violation); /content edited to {"route":"slow"} previews "Next: slow (was fast)"; Fork opens the new
//     run under its parent in the rail (⑂, indented), route marked ◆ and input dashed, and it runs slow, final (the API
//     says so) while the parent's JSON hash is unchanged. Fake-detector: a Replay from the same step runs fast, final.
//     route's Calls in the fork and in the replay say step 2 came from run 1 (edited, or as it was) and link run 1's
//     Calls, where its model call is; never that the step made no calls. The replay's trace says whose trace holds
//     steps 1-2. The preview never says a node "will run" past the next step ("Can run after that: final").
//  2. An approved approval-pair run replayed from its waiting step through the panel says "Asked again" and pauses at
//     both approvals again (Waiting for you); a node that did not finish at the step, and a decision, are refused in words.
//  3. API on the built omega dev: an earlier step's patch and an approval's are 422; nested replays at the parent level and
//     a child fork is 422 with the reason; a copied thread (from the rail's Copy) is independent of the original.
//  4. Changed code (a saved edit): the preview shows the amber line and "Run with the current code", required before Fork;
//     a renamed node makes the step say "Can't fork" and its fork actions disappear.
// Every non-loopback request is aborted and recorded (there must be none), and so is every CSP violation and page error.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, STUDIO_SELECTORS as S, waitForRunStatus, turnAction } from "../src/testing/page-objects.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";
import { clickStepRow, openRailOnLoad } from "./u2-support.js";

const SLOW = JSON.stringify({ route: "slow" });
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const card = (id: string) => `[data-testid="studio-node"][data-node-id="${id}"]`;

describe.each(e2eEngines())("W8 fork, replay and copy in %s (built omega dev; function models, deterministic)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];

  beforeAll(async () => {
    ws = await workspace(`fork-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers(); // before awaiting: a hook that times out must not kill the next engine block's omega dev
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function refused(route: string, body: unknown): Promise<{ status: number; code: string; message: string; details: any }> {
    const response = await fetch(dev.url + route, {
      method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    const answer = await response.json() as { error: { code: string; message: string; details?: unknown } };
    return { status: response.status, code: answer.error.code, message: answer.error.message, details: answer.error.details };
  }
  async function openPage(hashRoute: string): Promise<Page> {
    const watched = await watchedContext(browser);
    contexts.push(watched);
    const page = await watched.context.newPage();
    await openRailOnLoad(page);
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((target) => { window.location.hash = target; }, hashRoute);
    await page.waitForSelector(S.flowNode);
    return page;
  }
  async function cleanPages(): Promise<void> {
    for (const watched of contexts.splice(0)) {
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
  }
  const runOn = async (entryId: string, input: unknown) => {
    const thread = await dev.api(`/studio/v1/threads`, { entryId });
    return { thread, run: await dev.api(`/studio/v1/threads/${thread.id}/runs`, { input }) };
  };
  const strip = (run: any) => run.checkpoints.filter((item: any) => item.phase !== "finished");
  const afterRoute = (run: any) => strip(run).findIndex((item: any) => item.phase === "after_superstep" && item.completedNodeIds.includes("route"));
  const ranAfter = (run: any, superstep: number) => run.steps.filter((step: any) => step.superstep > superstep).map((step: any) => step.nodeId);
  const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
  /** The step panel at step `index + 1` of `runId`, by its link (the step strip that opened it is gone, STUDIO-10X §12.3). */
  async function openStep(page: Page, threadId: string, runId: string, index: number): Promise<void> {
    await page.evaluate((target) => { window.location.hash = target; },
      `#/t/${encodeURIComponent(threadId)}?run=${encodeURIComponent(runId)}&step=${index + 1}&tab=state`);
    await page.waitForSelector('[data-testid="step-panel"]');
  }
  /** Opens route's Calls on `runId`: the lineage line says `words`, nothing says the step made no calls, and the foot says `foot`. */
  async function routeCalls(page: Page, threadId: string, runId: string, words: string, foot: string): Promise<void> {
    await page.evaluate((target) => { window.location.hash = target; },
      `#/t/${encodeURIComponent(threadId)}?run=${encodeURIComponent(runId)}&node=route&tab=calls`);
    await expect.poll(() => runIdOf(page)).toBe(runId);
    await waitForRunStatus(page, "succeeded");
    const line = page.locator('[data-testid="calls-lineage"]');
    await expect.poll(async () => (await line.count()) > 0 ? (await line.innerText()).replace(/\s+/g, " ") : "").toBe(words);
    expect(await page.locator('[data-testid="node-calls"]').innerText()).not.toMatch(/made no model or tool calls|No calls yet|has not run/);
    expect(await page.locator('[data-testid="call"]').count()).toBe(0);
    // The step view says where the step is and where it came from (STUDIO-10X §6.6).
    expect(await page.locator('[data-testid="step-view-where"]').innerText()).toMatch(/step 2 of \d+$/);
    expect(await page.locator('[data-testid="step-view-meta"]').innerText()).toMatch(new RegExp(`^(\\d+ ms|\\d+\\.\\d s) · ${foot}$`));
  }
  /** Calm, with the header counting the decisions the server says are pending now (the badge follows over the stream). */
  async function calm(page: Page): Promise<void> {
    const pending = (await dev.api("/studio/v1/interrupts")).interrupts.filter((item: any) => item.kind !== "breakpoint").length;
    await expect.poll(() => calmViolations(page, pending), { timeout: 15_000 }).toEqual([]);
  }

  it("fake-detector FORK-A: edit route at step 2 in the side panel, preview 'Next: slow (was fast)', fork; it runs slow, final; a replay runs fast, final",
    async () => {
      const { thread, run } = await runOn("router", { question: "Which lane?" });
      expect(run.status).toBe("succeeded");
      const before = hash(await dev.api(`/studio/v1/runs/${run.id}`));
      const index = afterRoute(run);
      expect(index).toBe(1);
      const page = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
      await waitForRunStatus(page, "succeeded");
      // The story's row for route opens its panel, whose "Edit output and fork" is at the step route finished in.
      await clickStepRow(page, run.id, "route");
      await page.locator('[data-testid="node-fork-edit"]').click();
      const panel = page.locator('[data-testid="fork-panel"]');
      await expect.poll(async () => (await panel.locator(".panel-title").textContent())?.replace(/\s+/g, " ")).toBe("Fork Edit Route at step 2");
      await page.getByRole("button", { name: "View as JSON" }).click();
      await page.waitForSelector('[data-testid="fork-editor"][data-state="ready"]');
      const output = strip(run)[index].state.nodes.route;
      const shown = await page.locator(".cm-content").innerText();
      expect(JSON.parse(shown)).toEqual(output);
      // Calm: nothing to preview before an edit (no disabled button), one filled button at most.
      expect(await page.locator('[data-testid="fork-preview"]').count()).toBe(0);
      await calm(page);
      await page.locator(".cm-content").click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.press("Backspace");
      await page.keyboard.insertText(JSON.stringify({ ...output, content: SLOW }, null, 2));
      await page.locator('[data-testid="fork-preview"]').click();
      const lines = page.locator('[data-testid="fork-preview-lines"][data-state="ready"] .fork-line');
      await lines.first().waitFor();
      const words = await lines.allInnerTexts();
      // Steps by their names on the map, in the spec's words (turn, not run; §4).
      expect(words[0]).toBe("Next: Slow lane (was Fast lane)");
      expect(words).toContain("Reused from this turn: Input, Route");
      expect(words).toContain("Can run after that: Final");
      expect(words.filter((line) => /will run/i.test(line))).toEqual([]);
      expect(words.at(-1)).toBe("Not rewound: sandbox files, outside services, memory. Model output may differ.");
      await calm(page);
      expect((await dev.api("/studio/v1/runs")).runs.filter((item: any) => item.threadId === thread.id)).toHaveLength(1);
      await page.locator('[data-testid="fork-reason"]').fill("try the slow lane");
      await page.locator('[data-testid="fork-confirm"]').click();
      await expect.poll(() => runIdOf(page)).not.toBe(run.id);
      const forkId = runIdOf(page)!;
      await waitForRunStatus(page, "succeeded");
      const forked = await dev.api(`/studio/v1/runs/${forkId}`);
      expect(ranAfter(forked, strip(run)[index].superstep)).toEqual(["slow", "final"]);
      expect(forked.lineage).toMatchObject({ relation: "fork", parentRunId: run.id, parentStep: 2, editedNodeIds: ["route"], reason: "try the slow lane" });
      await expect.poll(() => page.locator(card("route")).getAttribute("data-edited")).toBe("true");
      expect(await page.locator(card("input")).getAttribute("data-inherited")).toBe("true");
      expect(await page.locator(card("slow")).getAttribute("data-status")).toBe("done");
      expect(await page.locator(card("fast")).getAttribute("data-status")).toBe("not-run");
      // The story says what the fork is: turn 1's Branch 2 of 2, named by the edited field and its step (the run bar's lineage note is gone),
      // with a "Back to original" button beside the name.
      const versions = page.locator(`[data-testid="turn"][data-run-id="${forkId}"] [data-testid="turn-versions"]`);
      await expect.poll(async () => (await versions.count()) > 0 ? (await versions.innerText()).replace(/\s+/g, " ") : "").toMatch(/Branch 2 of 2 Fork: content changed at Route Back to original$/);
      const row = page.locator(`[data-testid="thread-run"][data-run-id="${forkId}"]`);
      await row.waitFor();
      expect([await row.getAttribute("data-relation"), await row.getAttribute("data-depth"), await row.getAttribute("data-parent-run-id")])
        .toEqual(["fork", "1", run.id]);
      expect(await row.getAttribute("aria-current")).toBe("page");
      // Fake-detector: a replay from the same step runs fast, final. Back to version 1, the run the fork came from.
      await versions.locator('[data-testid="version-previous"]').click();
      await expect.poll(() => runIdOf(page)).toBe(run.id);
      await waitForRunStatus(page, "succeeded");
      // The fork's route (edited at step 2): its calls are on run 1, and the link opens them there.
      await routeCalls(page, thread.id, forkId, "Step 2 came from run 1, its output edited in this fork. Its calls are on that run.",
        "taken from run 1, edited in this fork");
      await page.locator('[data-testid="calls-lineage-parent"]').click();
      await expect.poll(() => runIdOf(page)).toBe(run.id);
      await waitForRunStatus(page, "succeeded");
      expect(Object.fromEntries(["node", "tab"].map((key) => [key, new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get(key)])))
        .toEqual({ node: "route", tab: "calls" });
      await page.waitForSelector('[data-testid="call"][data-kind="model"]');
      expect(await page.locator('[data-testid="calls-lineage"]').count()).toBe(0);
      // fast's row: "Replay from here" replays from the step that was about to run it (step 2). The story is behind the
      // route's step view: back to it first.
      await page.locator('[data-testid="step-view-back"]').click();
      await clickStepRow(page, run.id, "fast");
      await page.locator('[data-testid="step-menu"]').click();
      await page.locator('[data-testid="node-fork-replay"]').click();
      const replayLines = page.locator('[data-testid="fork-preview-lines"][data-state="ready"] .fork-line');
      await replayLines.first().waitFor();
      expect(await replayLines.first().innerText()).toBe("Next: Fast lane (unchanged)");
      await page.locator('[data-testid="fork-confirm"]').click();
      await expect.poll(() => runIdOf(page)).not.toBe(run.id);
      await waitForRunStatus(page, "succeeded");
      const replayed = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
      expect([replayed.lineage.relation, ranAfter(replayed, strip(run)[index].superstep)]).toEqual(["replay", ["fast", "final"]]);
      // The replay's route (taken as it was): the same words; its trace says steps 1-2 are on run 1's trace.
      await routeCalls(page, thread.id, replayed.id, "Step 2 came from run 1 as it was. Its calls are on that run.", "taken from run 1");
      await page.locator('[data-testid="step-view-back"]').click();
      await turnAction(page, "timing");
      await page.waitForSelector('[data-testid="trace-span"]');
      expect(await page.locator('[data-testid="trace-lineage"]').innerText())
        .toBe("Steps 1–2 came from run 1, so their spans are on that run's trace.");
      expect(await page.locator('[data-testid="trace-span"][data-node="route"]').count()).toBe(0);
      await page.locator('[data-testid="map-timing-toggle"]').click(); // [Map | Timing] back to the map (S2-TRACE)
      expect(hash(await dev.api(`/studio/v1/runs/${run.id}`))).toBe(before);
      await cleanPages();
    }, 120_000);

  it("fake-detector: an approved approval-pair run replayed from its waiting step asks again and waits; refusals are said in words", async () => {
    const { thread, run } = await runOn("approval-pair", { amount: 140 });
    expect(run.status).toBe("waiting");
    for (const item of (await dev.api(`/studio/v1/interrupts?runId=${run.id}`)).interrupts) {
      await dev.api(`/studio/v1/interrupts/${item.id}/resolve`, { decision: "approve", reason: "checked" });
    }
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${run.id}`)).status, { timeout: 20_000 }).toBe("succeeded");
    const approved = await dev.api(`/studio/v1/runs/${run.id}`);
    const waitingAt = strip(approved).findIndex((item: any) => item.phase === "waiting");
    // The first step after the approvals were decided (an after-step checkpoint): neither refund nor input finished in it.
    const laterAt = strip(approved).findIndex((item: any, at: number) => at > waitingAt && item.phase === "after_superstep");
    expect(laterAt).toBeGreaterThan(waitingAt);
    const page = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "succeeded");
    // A decision can't be edited; a node edited at a step it did not finish in says where it can be.
    await page.evaluate((target) => { window.location.hash = target; },
      `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}&step=${laterAt + 1}&node=refund&tab=fork`);
    await expect.poll(() => page.locator('[data-testid="fork-not-editable"]').getAttribute("data-kind")).toBe("decision");
    expect(await page.locator('[data-testid="fork-not-editable"]').innerText())
      .toBe("An Approval step's answer can't be edited. Replay from the step before it to answer it again.");
    await page.evaluate((target) => { window.location.hash = target; },
      `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}&step=${laterAt + 1}&node=input&tab=fork`);
    await expect.poll(() => page.locator('[data-testid="fork-not-editable"]').innerText()).toBe("Edit Input at step 1 instead");
    await page.locator('[data-testid="fork-move"]').click();
    await page.getByRole("button", { name: "View as JSON" }).click();
    await page.waitForSelector('[data-testid="fork-editor"][data-state="ready"]');
    // The takeover starts afresh at the step it moved to: the editor holds input's output there.
    expect(JSON.parse(await page.locator(".cm-content").innerText())).toEqual(strip(approved)[0].state.nodes.input);
    // Replay from the waiting step: the approvals made later are asked again.
    await page.locator('[data-testid="panel-close"]').click();
    await openStep(page, thread.id, run.id, waitingAt);
    await page.locator('[data-testid="step-fork-replay"]').click();
    const lines = page.locator('[data-testid="fork-preview-lines"][data-state="ready"] .fork-line');
    await lines.first().waitFor();
    const asking = (await lines.allInnerTexts()).find((line) => line.startsWith("Asked again: "));
    expect(asking?.replace(/^Asked again: /, "").replace(/ \(decided after this step\)$/, "").split(", ").sort()).toEqual(["Discount", "Refund"]);
    await page.locator('[data-testid="fork-confirm"]').click();
    await expect.poll(() => runIdOf(page)).not.toBe(run.id);
    const replayId = runIdOf(page)!;
    await waitForRunStatus(page, "waiting");
    expect((await dev.api(`/studio/v1/runs/${replayId}`)).status).toBe("waiting");
    const asked = (await dev.api(`/studio/v1/interrupts?runId=${replayId}`)).interrupts.map((item: any) => item.nodeId).sort();
    expect(asked).toEqual(["discount", "refund"]);
    expect((await dev.api(`/studio/v1/runs/${run.id}`)).status).toBe("succeeded");
    await cleanPages();
  }, 120_000);

  it("API on the built omega dev: earlier-step and approval patches are 422; nested replays at the parent level, a child fork is 422; " +
    "a thread copied from the rail is independent", async () => {
    const { run } = await runOn("router", { question: "API" });
    const steps = strip(run);
    const route = [{ nodeId: "route", op: "replace", path: "/content", value: SLOW }];
    const early = await refused(`/studio/v1/runs/${run.id}/fork?dryRun=1`, { checkpointId: steps[2].id, patch: route });
    expect([early.status, early.code, early.details.step]).toEqual([422, "patch_out_of_scope", 2]);
    const pair = (await runOn("approval-pair", {})).run;
    const decision = await refused(`/studio/v1/runs/${pair.id}/fork`, {
      checkpointId: strip(pair)[0].id, patch: [{ nodeId: "refund", op: "replace", path: "", value: {} }]
    });
    expect([decision.status, decision.code]).toEqual([422, "patch_forbidden_node_kind"]);
    const nested = (await runOn("nested", {})).run;
    const replay = await dev.api(`/studio/v1/runs/${nested.id}/fork`, { checkpointId: strip(nested)[0].id });
    expect([replay.run.status, ranAfter(replay.run, 0)]).toEqual(["succeeded", ["research", "final"]]);
    const child = await refused(`/studio/v1/runs/${nested.id}/fork`, { checkpointId: strip(nested)[1].id, ns: ["research"] });
    expect([child.status, child.code, child.details.nodeId]).toEqual([422, "fork_child_level", "research"]);
    expect(child.message).toContain("Forks start at the parent level");

    // Copy from the rail: the copy opens; a write to it leaves the original's runs unchanged, and the other way round.
    const { thread, run: first } = await runOn("router", { question: "Copy me" });
    await dev.api(`/studio/v1/runs/${first.id}/fork`, { checkpointId: strip(first)[1].id, patch: route });
    const originalRuns = (await dev.api(`/studio/v1/threads/${thread.id}`)).runs.map((item: any) => item.id);
    const before = await Promise.all(originalRuns.map(async (id: string) => hash(await dev.api(`/studio/v1/runs/${id}`))));
    const page = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(first.id)}`);
    const row = page.locator(`${S.threadRow}[data-thread-id="${thread.id}"]`);
    await row.locator('[data-testid="thread-menu"]').click();
    await page.locator('[data-testid="thread-copy"]').click();
    await expect.poll(() => new URL(page.url()).hash).not.toContain(encodeURIComponent(thread.id));
    const copyId = decodeURIComponent(new URL(page.url()).hash.split("?")[0]!.replace("#/t/", ""));
    const copy = await dev.api(`/studio/v1/threads/${copyId}`);
    expect([copy.runCount, copy.runs[1].relation, copy.runs[1].parentRunId]).toEqual([2, "fork", copy.runs[0].id]);
    await page.locator(`[data-testid="thread-run"][data-run-id="${copy.runs[1].id}"]`).waitFor();
    await dev.api(`/studio/v1/threads/${copyId}/runs`, { input: { question: "Only the copy" } });
    await dev.api(`/studio/v1/runs/${copy.runs[0].id}/fork`, { checkpointId: strip(first)[1].id });
    expect(await Promise.all(originalRuns.map(async (id: string) => hash(await dev.api(`/studio/v1/runs/${id}`))))).toEqual(before);
    const copyRuns = (await dev.api(`/studio/v1/threads/${copyId}`)).runs.map((item: any) => item.id);
    const copyBefore = await Promise.all(copyRuns.map(async (id: string) => hash(await dev.api(`/studio/v1/runs/${id}`))));
    await dev.api(`/studio/v1/threads/${thread.id}/runs`, { input: { question: "Only the original" } });
    expect(await Promise.all(copyRuns.map(async (id: string) => hash(await dev.api(`/studio/v1/runs/${id}`))))).toEqual(copyBefore);
    await cleanPages();
  }, 120_000);

  it("changed code: the preview shows the amber line and requires 'Run with the current code'; a renamed node can't be forked", async () => {
    const { thread, run } = await runOn("router", { question: "Drift" });
    const index = afterRoute(run);
    const routerFile = path.join(ws.project, "entries", "router.ts");
    const source = readFileSync(routerFile, "utf8");
    writeFileSync(routerFile, source.replace('decisionStep("slow", { label: "Slow lane" })', 'decisionStep("slow", { label: "Scenic lane" })'));
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${run.id}/drift`)).graph, { timeout: 30_000 }).toBe("older");
    const page = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}&step=${index + 1}&node=route&tab=fork`);
    await page.getByRole("button", { name: "View as JSON" }).click();
    await page.waitForSelector('[data-testid="fork-editor"][data-state="ready"]');
    const output = strip(run)[index].state.nodes.route;
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(JSON.stringify({ ...output, content: SLOW }, null, 2));
    await page.locator('[data-testid="fork-preview"]').click();
    await page.waitForSelector('[data-testid="fork-preview-lines"][data-state="drift"]');
    expect((await page.locator('[data-line="drift"]').innerText()).replace(/\s+/g, " ")).toBe("Scenic lane changed since this turn");
    expect(await page.locator('[data-testid="fork-confirm"]').count()).toBe(0);
    await calm(page);
    const refusal = await refused(`/studio/v1/runs/${run.id}/fork`, {
      checkpointId: strip(run)[index].id, patch: [{ nodeId: "route", op: "replace", path: "/content", value: SLOW }]
    });
    expect([refusal.status, refusal.code]).toEqual([409, "drift_not_acknowledged"]);
    await page.locator('[data-testid="fork-acknowledge"]').check();
    await page.waitForSelector('[data-testid="fork-preview-lines"][data-state="ready"]');
    await page.locator('[data-testid="fork-confirm"]').click();
    await expect.poll(() => runIdOf(page)).not.toBe(run.id);
    await waitForRunStatus(page, "succeeded");
    expect(ranAfter(await dev.api(`/studio/v1/runs/${runIdOf(page)}`), strip(run)[index].superstep)).toEqual(["slow", "final"]);
    // Rename fast: the steps that relied on it can't be forked, and their fork actions disappear.
    writeFileSync(routerFile, readFileSync(routerFile, "utf8").replace(/"fast"/g, '"fast2"'));
    await expect.poll(async () => (await dev.api(`/studio/v1/runs/${run.id}/drift`)).checkpoints.some((item: any) => item.forkable === "blocked"),
      { timeout: 30_000 }).toBe(true);
    const drift = await dev.api(`/studio/v1/runs/${run.id}/drift`);
    const blockedAt = strip(run).findIndex((item: any) => drift.checkpoints.find((entry: any) => entry.checkpointId === item.id)?.forkable === "blocked");
    await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "succeeded");
    await openStep(page, thread.id, run.id, blockedAt);
    await page.waitForSelector('[data-testid="forkability"][data-forkable="blocked"]', { timeout: 15_000 });
    expect((await page.locator('[data-testid="forkability"]').innerText()).replace(/\s+/g, " ")).toBe("Can't fork: node fast no longer exists");
    // The step's fork actions read the same drift; they are gone once it says blocked.
    await expect.poll(() => page.locator('[data-testid="step-fork-actions"]').count(), { timeout: 5_000 }).toBe(0);
    const blocked = await refused(`/studio/v1/runs/${run.id}/fork`, { checkpointId: strip(run)[blockedAt].id, acknowledgeDrift: true });
    expect([blocked.status, blocked.code, blocked.message]).toEqual([409, "checkpoint_not_forkable", "Can't fork: node `fast` no longer exists"]);
    await cleanPages();
  }, 120_000);
});
