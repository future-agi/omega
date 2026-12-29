// Lane S2-TRACE (STUDIO-10X §6.13, §6.14, §6.4 nested loops, P22; the owner: "I can't see traces"), end to end in
// Chromium, Firefox and WebKit against the BUILT `omega dev`, scripted (the fixture's keyless function model, so every
// number is deterministic). On `support-tools` (an agent that calls write_file, which asks first, then answers; two tool
// steps after it):
//   1. Timing is the turn's trace tree in the map's place, from [Map | Timing]: wall-clock with agent time and a person's
//      time apart, every step, wait and call with its real offset, a hatched wait, one tab stop; a model call opens in
//      place with its tokens, latency, offset, cost (not priced: no price set for its model), prompt and reply; no id and no path.
//   2. The step view lists the step's calls under "LLM calls (N)"; the story row says "N calls inside" and opens them.
//   3. Try this call sends that one model call again with other instructions: no run is made, no tool runs (writes.log
//      is unchanged and the planned write_file is said "not run"), the answer sits beside the original, and nothing is
//      applied until "Use for new turns" (a setting, chosen; the composer says it) or "Rerun from this step" (a replay
//      from the checkpoint before the step with that setting, which reuses input and runs assist again).
// Every state is measured against the density budget (at most 14) at 1440 and 390; screenshots light and dark go to
// `.omega/program/S2-TRACE/e2e/` (STUDIO_S2_TRACE_EVIDENCE overrides).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunTotals, StudioRunView, StudioTraceTree } from "@omega/studio-protocol/client";
import { calmViolations, openEntry, startRun, STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { AT_REST_BUDGET, CHATS_LIST_BUDGET, density } from "./density.js";
import { e2eEngines, killAllDevServers, launchEngine, REPO, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { axeSerious, screenshotAsIs } from "./u2-support.js";

const PROMPT_MARKER = "desk-policy-marker-7d1c";
const NOTE = { note: "Customer asked for a refund of order A-1001.", file: "ticket-42.txt" };
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
// Ids and the runtime's record (calm rules 9 and 12): a run, thread, trace or call id, a node or wait key, a path, and
// the agent run record's own fields (an agent step's output is that record; S2-TRACE verdict 1).
const IDS = new RegExp(["workflow_run_", "model_call_", "call_write_file", "\\bstep:", "\\bwait:", "\\.omega/", "traces/", "\\.jsonl?\\b",
  "\\brun_[0-9a-f]{8}", "\\bthread_[0-9a-f]{8}", "\\btrace_[0-9a-f]{8}", "agentId", "sessionId", "traceId", "toolResults", "learningItems",
  "memoriesWritten"].join("|"));

function evidence(): string {
  const dir = process.env.STUDIO_S2_TRACE_EVIDENCE ?? path.join(REPO, ".omega", "program", "S2-TRACE", "e2e");
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe.each(e2eEngines())("S2-TRACE the trace, LLM calls and Try this call in %s (built omega dev; function model)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let outbox: string;
  const counts: Record<string, Record<number, { count: number; counted: readonly string[] }>> = {};

  beforeAll(async () => {
    ws = await workspace(`s2-trace-${engine}`);
    outbox = path.join(ws.dir, "outbox");
    dev = await startDev(ws.project, { ...ws.env, OMEGA_STUDIO_FIXTURE_OUT: outbox });
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    writeFileSync(path.join(evidence(), `density-${engine}.json`), `${JSON.stringify(counts, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  const writes = () => (existsSync(path.join(outbox, "writes.log")) ? readFileSync(path.join(outbox, "writes.log"), "utf8").split("\n").filter(Boolean).length : 0);

  /** The density of the page now, recorded, at most the budget; the opened list of conversations has its own. */
  async function measure(page: Page, state: string): Promise<void> {
    await page.mouse.move(2, 2);
    await page.waitForFunction(() => [...document.querySelectorAll(".map-controls")].every((el) => getComputedStyle(el).opacity === "0"), undefined, { timeout: 2_000 }).catch(() => {});
    const width = page.viewportSize()?.width ?? 0;
    const found = await density(page, { chatsOpened: state === "rail-open" });
    (counts[state] ??= {})[width] = found;
    expect(found.count, `${state} at ${width}: ${found.counted.join(", ")}`).toBeLessThanOrEqual(AT_REST_BUDGET);
    expect(found.chats.length, `${state} at ${width}, the list: ${found.chats.join(", ")}`).toBeLessThanOrEqual(CHATS_LIST_BUDGET);
  }

  /** Screenshots at 1440 and 390, light and dark (Chromium and Firefox; WebKit's CSP note is handled by screenshotAsIs). */
  async function shots(page: Page, watched: WatchedContext, name: string): Promise<void> {
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForTimeout(120);
      await screenshotAsIs(page, engine, path.join(evidence(), `${engine}-${name}-${page.viewportSize()?.width ?? 0}-${theme}.png`), watched);
    }
    await page.emulateMedia({ colorScheme: "light" });
  }

  async function answeredTurn(page: Page): Promise<string> {
    await openEntry(page, "support-tools");
    const before = writes();
    await startRun(page, NOTE);
    await waitForRunStatus(page, "waiting", 30_000);
    const runId = runIdOf(page);
    const pending = await dev.api<{ interrupts: Array<{ id: string; status: string }> }>(`/studio/v1/interrupts?runId=${encodeURIComponent(runId)}`);
    await dev.api(`/studio/v1/interrupts/${encodeURIComponent(pending.interrupts.find((item) => item.status === "pending")!.id)}/resolve`, { decision: "approve" });
    await waitForRunStatus(page, "succeeded", 30_000);
    expect(writes(), "the turn's own write_file ran once").toBe(before + 1);
    return runId;
  }

  async function openPage(width = 1440): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width, height: width === 390 ? 844 : 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    return { watched, page };
  }

  async function finish(watched: WatchedContext, page: Page, waiting = 0): Promise<void> {
    await expect.poll(() => calmViolations(page, waiting), { timeout: 15_000 }).toEqual([]);
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }

  it("Timing is the turn's trace tree in the map's place: wall-clock, agent and a person's time apart, every step, wait and call at its " +
    "offset, one tab stop; a model call opens in place with tokens, latency, offset, cost (not priced: no price set for its model), prompt and reply; no id or path", async () => {
    const { watched, page } = await openPage();
    const runId = await answeredTurn(page);
    const toggle = page.locator('[data-testid="map-timing-toggle"]');
    expect(await toggle.getAttribute("aria-checked")).toBe("false");
    await measure(page, "answer");
    await toggle.click();
    await page.waitForSelector('[data-testid="map-pane"] [data-testid="timing-view"] [data-testid="trace-span"]');
    expect(await toggle.getAttribute("aria-checked")).toBe("true");
    expect(await page.evaluate(() => (document.querySelector('[data-testid="map-pane"] .react-flow') as HTMLElement | null)?.getBoundingClientRect().width ?? 0),
      "nothing over the canvas: it is out of sight").toBe(0);
    const tree = await dev.api<{ wallMs: number; agentMs: number; humanWaitMs: number; nodes: Array<{ kind: string; offsetMs: number | null; parentId: string | null; id: string }> }>(
      `/studio/v1/runs/${encodeURIComponent(runId)}/trace-tree`);
    const rows = await page.locator(S.traceSpan).evaluateAll((items) => items.map((item) => ({
      kind: (item as HTMLElement).dataset.kind, name: (item as HTMLElement).dataset.name, depth: (item as HTMLElement).dataset.depth,
      hatched: (item as HTMLElement).dataset.hatched, tab: item.getAttribute("tabindex"), left: parseFloat((item.querySelector(".trace-bar") as HTMLElement).style.left)
    })));
    expect(rows.length, "the whole turn, then one row per node of the tree").toBe(tree.nodes.length + 1);
    expect(rows.filter((row) => row.kind === "step").map((row) => row.name)).toEqual(["input", "assist", "export", "sync", "final"].filter((id) => rows.some((row) => row.name === id)));
    expect(rows.filter((row) => row.kind === "model").map((row) => row.depth)).toEqual(["1", "1"]);
    expect(rows.filter((row) => row.kind === "tool").map((row) => row.name)).toEqual(expect.arrayContaining(["write_file", "export_report", "sync_crm"]));
    expect(rows.filter((row) => row.hatched === "true").map((row) => row.kind), "the person's wait is hatched").toEqual(["wait"]);
    expect(rows.filter((row) => row.tab === "0"), "one tab stop").toHaveLength(1);
    // Real offsets: a call starts no earlier than its step.
    const assist = rows.find((row) => row.kind === "step" && row.name === "assist")!;
    for (const call of rows.filter((row) => row.kind === "model")) expect(call.left).toBeGreaterThanOrEqual(assist.left);
    const summary = await page.locator('[data-testid="trace-count"]').innerText();
    expect(summary).toMatch(/^[\d.]+ s wall-clock · agent [\d.]+ s · waiting for you [\d.]+ s · 2 model calls · 3 tool calls/);
    expect(tree.agentMs + tree.humanWaitMs, "agent time and a person's time are apart, within the wall-clock").toBeLessThanOrEqual(tree.wallMs + 1);
    expect(await page.locator('[data-testid="trace-hatch-note"]').count()).toBe(1);
    const text = await page.locator('[data-testid="timing-view"]').innerText();
    expect(text, "no run id, call id, node id or path (rule 9)").not.toMatch(IDS);
    expect(text).not.toMatch(/^(input|assist|export|sync|final)$/m);
    await measure(page, "timing");
    // Keyboard: the tree is one stop; arrows move, Enter opens the row in place.
    await page.locator(`${S.traceSpan}[tabindex="0"]`).focus();
    const firstModel = rows.findIndex((row) => row.kind === "model");
    for (let at = 0; at < firstModel; at += 1) await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const details = page.locator(`${S.traceSpan}[data-open="true"] [data-testid="trace-details"]`);
    await details.waitFor();
    expect(await details.getAttribute("data-kind")).toBe("model");
    expect(await details.locator('[data-testid="trace-tokens"] dd').innerText()).toBe("32 in · 9 out tokens");
    expect(await details.locator('[data-testid="trace-cost"] dd').innerText()).toBe("No price set for support-tools-function-deterministic");
    expect(await details.locator('[data-testid="trace-unpriced"]').count(), "the reason is not said a second time").toBe(0);
    expect(await details.locator('[data-testid="trace-runs-here"]').count()).toBe(0);
    expect(await details.locator('[data-testid="trace-offset"] dd').innerText()).toMatch(/^\+[\d.]+ s after the turn started$/);
    expect(await details.locator('[data-testid="trace-took"] dd').innerText()).toMatch(/^[\d.]+ s$/);
    expect(await details.locator('[data-testid="trace-prompt"]').innerText()).toContain(PROMPT_MARKER);
    expect(await details.locator('[data-testid="trace-try-call"]').count()).toBe(1);
    await measure(page, "timing-model-open");
    await shots(page, watched, "timing-model-open");
    expect(await axeSerious(page), "axe: Timing with a call open").toEqual([]);
    // Every row opened in turn, each scanned once open (rules 9 and 12): the whole turn, every step (an agent step's
    // output, and the next step's input, are the agent's run record), every call and the wait say no id and no runtime
    // field. The scan above saw the rows closed; this one sees what each says when it is read.
    const spans = page.locator(S.traceSpan);
    const total = await spans.count();
    expect(total).toBe(rows.length);
    for (let at = 0; at < total; at += 1) {
      const row = spans.nth(at);
      if (await row.getAttribute("data-open") !== "true") await row.click();
      const opened = row.locator('[data-testid="trace-details"]');
      await opened.waitFor();
      const label = `row ${at} (${await row.getAttribute("data-kind") ?? "turn"} ${await row.getAttribute("data-name") ?? ""}) opened`;
      expect(await opened.innerText(), label).not.toMatch(IDS);
      if (await row.getAttribute("data-kind") === "step" && await row.getAttribute("data-name") === "assist") {
        expect(await opened.locator('[data-testid="trace-output"]').innerText(), "the agent's answer, not its record").not.toMatch(/^\s*\{/m);
      }
    }
    // Shift+T, from anywhere but a field, brings the map back, drawn.
    await page.locator("body").press("Shift+T");
    await expect.poll(() => page.evaluate(() => (document.querySelector('[data-testid="map-pane"] .react-flow') as HTMLElement | null)?.getBoundingClientRect().width ?? 0)).toBeGreaterThan(0);
    expect(await page.locator('[data-testid="timing-view"]').count()).toBe(0);
    // With the conversations list open the toggle stays in sight, because the turn's chat has a History beside Timing
    // (calls.css), and Shift+T opens Timing as before.
    await page.locator("body").press("\\");
    await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]');
    await expect.poll(() => toggle.isVisible()).toBe(true);
    await measure(page, "rail-open");
    await page.locator("body").press("Shift+T");
    await page.waitForSelector('[data-testid="map-pane"] [data-testid="timing-view"] [data-testid="trace-span"]');
    expect([await toggle.isVisible(), await toggle.getAttribute("aria-checked")]).toEqual([true, "true"]);
    await toggle.click();
    await expect.poll(() => page.locator('[data-testid="timing-view"]').count()).toBe(0);
    await page.locator("body").press("\\");
    await page.waitForSelector('[data-testid="threads-rail"][data-open="true"]', { state: "detached" });
    await expect.poll(() => toggle.isVisible()).toBe(true);
    await finish(watched, page);
  }, 180_000);

  it("the step view lists the step's calls under LLM calls (N); the story row says N calls inside and opens a model call in the step view", async () => {
    const { watched, page } = await openPage();
    await answeredTurn(page);
    await page.locator('[data-testid="studio-node"][data-node-id="assist"]').click();
    await page.waitForSelector(`${S.stepView}[data-node-id="assist"] ${S.nodeCalls}`);
    // The page reads the turn's calls just after the turn is done.
    await expect.poll(() => page.locator('[data-testid="step-view-calls-heading"]').innerText(), { timeout: 15_000 }).toBe("LLM calls (2) · and the 1 tool call they asked for");
    expect(await page.locator(`${S.nodeCalls} [data-testid="call"][data-kind="model"]`).count()).toBe(2);
    expect(await page.locator('[data-testid="step-view-try-call"]').count()).toBe(1);
    await measure(page, "step-view");
    // Timing beside the step view: its rows open in place with no action of their own, and the list here offers no
    // second Try this call (Timing's rows have it when no step is open): within the budget.
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.locator(`${S.traceSpan}[data-kind="model"]`).first().click();
    await page.waitForSelector('[data-testid="trace-details"]');
    expect(await page.locator('[data-testid="trace-try-call"], [data-testid="trace-open-step"], [data-testid="step-view-try-call"]').count()).toBe(0);
    await measure(page, "step-view-timing");
    await shots(page, watched, "step-view-timing");
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await measure(page, "step-view");
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "no sideways scroll at 390 (P10)").toBeLessThanOrEqual(390);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(S.stepViewBack).click();
    // The story: the steps group, then the agent row's calls inside it.
    const group = page.locator('[data-testid="steps-group"]').last();
    if (await group.getAttribute("data-open") !== "true") await group.locator('[data-testid="steps-toggle"]').click();
    const nested = page.locator('[data-testid="step-row"][data-step-node="assist"] [data-testid="step-nested-toggle"]');
    await expect.poll(() => nested.innerText(), { timeout: 15_000 }).toContain("3 calls inside");
    await nested.click();
    const calls = page.locator('[data-testid="step-row"][data-step-node="assist"] [data-testid="step-nested-call"]');
    expect(await calls.evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.kind))).toEqual(["model", "tool", "model"]);
    expect(await calls.nth(0).innerText()).toMatch(/^Model call 1 · support-tools-function-deterministic · 41 tokens · [\d.]+ s$/);
    expect(await calls.nth(1).innerText()).toContain('write_file(path: "ticket-42.txt"');
    await measure(page, "story-nested-open");
    await shots(page, watched, "story-nested-open");
    // The first question for the step's calls is answered a second late: the call opens all the same.
    let late = 1_000;
    await page.route(/\/calls\?nodeId=assist$/, async (route) => {
      const wait = late;
      late = 0;
      await new Promise((resolve) => setTimeout(resolve, wait));
      await route.continue();
    });
    await calls.nth(2).locator("button").click();
    await page.waitForSelector(`${S.stepView}[data-node-id="assist"] [data-testid="call"][data-asked="true"]`);
    await finish(watched, page);
  }, 180_000);

  it("Try this call sends one model call again: no run, no tool runs, the answer beside the original, not applied until Use for new " +
    "turns (a setting, chosen) or Rerun from this step (a replay from before the step with that setting)", async () => {
    const { watched, page } = await openPage();
    const runId = await answeredTurn(page);
    const thread = (await dev.api<{ view?: { threadId: string | null }; threadId?: string | null }>(`/studio/v1/runs/${encodeURIComponent(runId)}`));
    const threadId = thread.threadId ?? thread.view?.threadId ?? null;
    const runsNow = async () => (await dev.api<{ runs: unknown[] }>(`/studio/v1/threads/${encodeURIComponent(threadId!)}`)).runs?.length ?? 0;
    const runsBefore = await runsNow();
    // From Timing: the first model call's Try this call opens Try on it, in the whole workspace (§6.13): the composer and
    // the map pane are out of sight (kept), and the right column is the map again when it closes.
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.locator(`${S.traceSpan}[data-kind="model"]`).first().click();
    await page.locator('[data-testid="trace-try-call"]').click();
    await page.waitForSelector('[data-testid="try-call"][data-node-id="assist"]');
    expect(await page.locator(".composer").isVisible(), "the composer is out of sight while Try is open").toBe(false);
    expect(await page.locator('[data-testid="map-pane"]').isVisible(), "the map pane is out of sight while Try is open").toBe(false);
    expect(await page.locator('[data-testid="timing-view"]').count(), "Timing gave the right column back to the map").toBe(0);
    expect(await page.locator('[data-testid="try-call-system"]').inputValue()).toContain(PROMPT_MARKER);
    expect(await page.locator('[data-testid="try-call-original"]').innerText()).toContain("32 in · 9 out tokens");
    await measure(page, "try-open");
    const writesBefore = writes();
    // Change the instructions; run the one call.
    await page.locator('[data-testid="try-call-system"]').fill(`${await page.locator('[data-testid="try-call-system"]').inputValue()}\nAlways answer in one sentence.`);
    await page.locator('[data-testid="try-call-run"]').click();
    const result = page.locator('[data-testid="try-call-result"]').first();
    await result.waitFor({ timeout: 30_000 });
    expect(await result.locator(".try-call-column-title").innerText()).toBe("Try 1 · prompt");
    expect(await result.locator('[data-testid="try-call-planned"]').innerText()).toMatch(/^would call write_file\(path: "ticket-42\.txt", content: .*\) · not run$/);
    expect(await page.locator('[data-testid="try-call-not-applied"]').innerText()).toBe("Not applied to Support tools: what it runs with has not changed.");
    expect(await page.locator('[data-testid="try-call-setting-note"]').innerText()).toContain("on top of what this turn ran with (As written)");
    expect(writes(), "no tool ran").toBe(writesBefore);
    expect(await runsNow(), "no run was made").toBe(runsBefore);
    const receipts = await dev.api<{ receipts: Array<{ operationId: string; summary: string }> }>("/studio/v1/receipts");
    expect(receipts.receipts.some((item) => item.operationId === "tryRunCall" && item.summary.includes("nothing was applied to the agent"))).toBe(true);
    await page.waitForSelector('[data-testid="try-call-plan"]');
    const plan = await page.locator('[data-testid="try-call-plan"]').innerText();
    expect(plan).toMatch(/Reused from this turn:/);
    // The step the button reruns runs again with the tried settings: never "(unchanged)" (round-2 finding 3).
    expect(plan).toMatch(/^Runs again with new settings: \S/m);
    expect(plan).not.toContain("unchanged");
    await measure(page, "try-answered");
    await shots(page, watched, "try-answered");
    expect(await axeSerious(page), "axe: Try this call answered").toEqual([]);
    await page.setViewportSize({ width: 390, height: 844 });
    await measure(page, "try-answered");
    expect(await page.evaluate(() => document.documentElement.scrollWidth), "no sideways scroll at 390 (P10)").toBeLessThanOrEqual(390);
    await shots(page, watched, "try-answered");
    await page.setViewportSize({ width: 1440, height: 900 });
    // A model no provider here serves: said in words, nothing else changes.
    await page.locator('[data-testid="try-call-model"]').fill("openrouter:google/gemini-3.5-flash");
    await page.locator('[data-testid="try-call-run"]').click();
    await expect.poll(() => page.locator('[data-testid="try-call-problem"]').innerText().catch(() => ""), { timeout: 30_000 }).toMatch(/openrouter|OPENROUTER|key/i);
    await page.locator('[data-testid="try-call-model"]').fill("support-tools-function-deterministic");
    // Use for new turns: the setting is written and chosen.
    await page.locator('[data-testid="try-call-keep"]').click();
    await expect.poll(() => page.locator('[data-testid="try-call-not-applied"]').innerText(), { timeout: 15_000 }).toContain('the agent "Assist as tried" (v1)');
    const catalog = await dev.api<{ presets: Array<{ id: string; name: string; versions: Array<{ config: { nodes?: Record<string, { instructions?: string }> } }> }> }>(
      "/studio/v1/entries/support-tools/presets");
    const kept = catalog.presets.find((preset) => preset.name === "Assist as tried")!;
    expect(kept.versions.at(-1)!.config.nodes!.assist!.instructions).toContain("Always answer in one sentence.");
    // Rerun from this step: back, Try again on the same call, then the rerun (its plan was on screen first).
    await page.keyboard.press("Escape");
    await page.waitForSelector(`${S.stepView}[data-node-id="assist"]`);
    await page.locator('[data-testid="step-view-try-call"]').click();
    await page.locator('[data-testid="try-call-system"]').fill("Say what happened in one line.");
    await page.locator('[data-testid="try-call-run"]').click();
    await page.locator('[data-testid="try-call-result"]').first().waitFor({ timeout: 30_000 });
    await page.locator('[data-testid="try-call-rerun"]').click();
    await expect.poll(() => runIdOf(page), { timeout: 30_000 }).not.toBe(runId);
    const rerun = await dev.api<{ lineage?: { relation: string; parentRunId: string; inheritedNodeIds: string[] }; preset?: { name: string; version: number } }>(
      `/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
    expect(rerun.lineage?.relation).toBe("replay");
    expect(rerun.lineage?.parentRunId).toBe(runId);
    expect(rerun.lineage?.inheritedNodeIds).toContain("input");
    expect(rerun.preset).toMatchObject({ name: "Assist as tried", version: 2 });
    // The rerun runs Assist again, which asks for write_file again: it waits for a person, as the first turn did, and
    // the badge says so (waiting on it here, never racing it).
    await waitForRunStatus(page, "waiting", 30_000);
    await finish(watched, page, 1);
  }, 240_000);

  it("Try this call on a turn that ran with a setting opens on that setting's temperature, sends nothing it did not change, and what it " +
    "keeps is that setting plus what was tried (S2-TRACE verdict 2)", async () => {
    const warm = await dev.api<{ id: string }>("/studio/v1/entries/support-tools/presets", { name: "Warm assist", config: { nodes: { assist: { temperature: 0.3 } } } });
    await dev.api("/studio/v1/entries/support-tools/presets/default", { presetId: warm.id });
    try {
      const { watched, page } = await openPage();
      const runId = await answeredTurn(page);
      expect((await dev.api<{ preset?: { name: string } }>(`/studio/v1/runs/${encodeURIComponent(runId)}`)).preset?.name, "the turn ran with the setting").toBe("Warm assist");
      await page.locator('[data-testid="studio-node"][data-node-id="assist"]').click();
      await page.locator('[data-testid="step-view-try-call"]').click();
      await page.waitForSelector('[data-testid="try-call"][data-node-id="assist"]');
      expect(await page.locator('[data-testid="try-call-temperature"]').inputValue(), "the temperature the turn ran with").toBe("0.3");
      await page.locator('[data-testid="try-call-system"]').fill("Say what happened in one line.");
      await page.locator('[data-testid="try-call-run"]').click();
      const result = page.locator('[data-testid="try-call-result"]').first();
      await result.waitFor({ timeout: 30_000 });
      expect(await result.locator(".try-call-column-title").innerText(), "only the prompt changed; the temperature is the turn's").toBe("Try 1 · prompt");
      expect(await page.locator('[data-testid="try-call-setting-note"]').innerText()).toContain('on top of the setting this turn ran with, "Warm assist" v1');
      await measure(page, "try-answered-setting");
      await page.locator('[data-testid="try-call-keep"]').click();
      await expect.poll(() => page.locator('[data-testid="try-call-not-applied"]').innerText(), { timeout: 15_000 }).toContain('the agent "Assist as tried"');
      const catalog = await dev.api<{ presets: Array<{ name: string; versions: Array<{ config: { nodes?: Record<string, Record<string, unknown>> } }> }> }>(
        "/studio/v1/entries/support-tools/presets");
      const kept = catalog.presets.find((preset) => preset.name === "Assist as tried")!;
      expect(kept.versions.at(-1)!.config.nodes, "the turn's setting, with only the tried instructions added").toEqual({
        assist: { temperature: 0.3, instructions: "Say what happened in one line." }
      });
      // A rerun the test before left waiting on its write_file still waits (the badge counts it); nothing here added one.
      const pending = await dev.api<{ interrupts: Array<{ status: string }> }>("/studio/v1/interrupts");
      await finish(watched, page, pending.interrupts.filter((item) => item.status === "pending").length);
    } finally {
      await dev.api("/studio/v1/entries/support-tools/presets/default", { presetId: null });
    }
  }, 180_000);

  it("a turn that runs a child workflow (the fixture's `nested`): Timing lists the steps it ran, each Done, with the child's echo_env " +
    "under Research on the map's Research; no step is made up and nothing says Interrupted (round-2 finding 1)", async () => {
    const { watched, page } = await openPage();
    await openEntry(page, "nested");
    await startRun(page, { name: "Ada" });
    await waitForRunStatus(page, "succeeded", 30_000);
    // Through the worker (omega dev) the child's start (`studio.subgraph` holding its `workflow.started`, naming Research)
    // is stored before the child's call: the order the trace tree places a child's calls by (summary/call-steps.ts).
    const response = await fetch(`${dev.url}/studio/v1/runs/${encodeURIComponent(runIdOf(page))}/stream`, {
      headers: { authorization: `Bearer ${dev.token}` }, signal: AbortSignal.timeout(15_000)
    });
    const stored = (await response.text()).split("\n").filter((line) => line.startsWith("data: "))
      .flatMap((line) => { try { return [JSON.parse(line.slice(6)) as { kind?: string; metadata?: { event?: { kind?: string; parentNodeId?: string } } }]; } catch { return []; } });
    const childStart = stored.findIndex((item) => item.kind === "studio.subgraph" && item.metadata?.event?.kind === "workflow.started" &&
      item.metadata.event.parentNodeId === "research");
    const childCall = stored.findIndex((item) => item.kind === "studio.tool.started");
    expect([childStart >= 0, childCall > childStart], `${childStart} before ${childCall}`).toEqual([true, true]);
    const tree = await dev.api<StudioTraceTree>(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}/trace-tree`);
    expect(tree.nodes.filter((node) => node.kind === "step").map((node) => [node.nodeId, node.status, node.startedAt !== null]))
      .toEqual([["input", "succeeded", true], ["research", "succeeded", true], ["final", "succeeded", true]]);
    expect(tree.nodes.filter((node) => node.kind !== "step").map((node) => [node.kind, node.parentId, node.nodeId, node.status]))
      .toEqual([["tool", "step:research:1", "echo", "succeeded"]]);
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.waitForSelector(`${S.traceSpan}[data-kind="tool"]`);
    const rows = await page.locator(S.traceSpan).evaluateAll((items) => items.map((item) =>
      [item.getAttribute("data-kind"), item.getAttribute("aria-level"), item.getAttribute("data-node"), item.getAttribute("data-status")]));
    expect(rows).toEqual([
      ["run", "1", "", "succeeded"], ["step", "1", "input", "succeeded"], ["step", "1", "research", "succeeded"], ["tool", "2", "research", "succeeded"],
      ["step", "1", "final", "succeeded"]
    ]);
    const words = await page.locator('[data-testid="timing-view"]').innerText();
    expect(words).not.toMatch(/Interrupted|no end recorded/);
    expect(words).not.toMatch(IDS);
    // Reruns earlier tests left waiting on their write_file still wait (the badge counts them); this turn added none.
    const pending = await dev.api<{ interrupts: Array<{ status: string }> }>("/studio/v1/interrupts");
    await finish(watched, page, pending.interrupts.filter((item) => item.status === "pending").length);
  }, 120_000);

  it("every entry kind of the fixture (API): the trace tree's steps are the steps the turn ran, every call sits under one, and the " +
    "step rows add up to the run (round-2 finding 1, beyond `nested`)", async () => {
    const cases: Array<readonly [string, unknown]> = [
      ["nested", { name: "Ada" }], ["team", "Where is order A-1001?"], ["handoffs", "Where is my refund for order A-1001?"], ["society", { deadlineDays: 14 }],
      ["tree", { version: "2.4.0" }], ["router", { question: "Which lane?" }], ["guarded", "Where is order A-1001?"], ["slow-steps", {}]
    ];
    for (const [entry, input] of cases) {
      let view = await dev.api<StudioRunView>("/studio/v1/runs", { entry, input });
      for (let tries = 0; tries < 120 && ["running", "queued", "starting"].includes(view.status); tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        view = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(view.id)}`);
      }
      expect(view.status, entry).toBe("succeeded");
      const id = encodeURIComponent(view.id);
      const tree = await dev.api<StudioTraceTree>(`/studio/v1/runs/${id}/trace-tree`);
      const totals = await dev.api<StudioRunTotals>(`/studio/v1/runs/${id}/totals`);
      const steps = tree.nodes.filter((node) => node.kind === "step");
      expect([...new Set(steps.map((node) => node.nodeId))].sort(), `${entry}: the steps it ran`).toEqual([...new Set(view.steps.map((step) => step.nodeId))].sort());
      expect(steps.filter((node) => node.status !== "succeeded" || node.startedAt === null).map((node) => node.nodeId), `${entry}: steps not Done`).toEqual([]);
      const loose = tree.nodes.filter((node) => (node.kind === "model" || node.kind === "tool") && node.parentId === null);
      expect(loose.map((node) => node.id), `${entry}: calls under no step`).toEqual([]);
      expect(totals.steps.map((row) => [row.nodeId, row.occurrence]), `${entry}: the tree's steps are the totals' rows`).toEqual(steps.map((node) => [node.nodeId, node.occurrence]));
      expect([totals.steps.reduce((sum, row) => sum + row.modelCalls, 0), totals.steps.reduce((sum, row) => sum + row.toolCalls, 0)], `${entry}: rows add up`)
        .toEqual([totals.modelCalls, totals.toolCalls]);
    }
  }, 180_000);
});
