// Lane U4 S2-EDIT: change a step and rerun it, end to end in Chromium, Firefox and WebKit (Playwright 1.60) against the
// BUILT `omega dev` and the fixture project (function models and fixture tools: deterministic, keyless, nothing leaves
// the machine). Every non-loopback request is aborted and recorded (there must be none), every CSP violation and page
// error too.
//  1. Settings for a node: the gear on Route's card (none on Input's) opens Settings in the left column with the map full
//     on the right. The instructions box holds Route's own instructions as written (its value, not a placeholder); a model
//     with no credential here is refused in words and nothing is saved; one line is added by typing at the end of the
//     text, as a person does, and is marked under the box ("instructions (+1 line)"); with a temperature it is saved as a
//     setting; Rerun from step 2 shows the server's plan ("Runs again with new settings: Route", Input reused) before
//     anything runs (no new run); the rerun is a version of the turn whose Route call was sent the written instructions
//     with the added line while Input made none; the next turn is sent with the setting.
//  2. Edit output and continue opens in the left column (the map stays full); Rerun from here (no edit) from a step: both
//     are versions of the one turn, never new turns.
//  3. Edit code: Code on Checkout's selected charge card opens chargeCard's code from entries/checkout.ts; a change is
//     reviewed as a diff (+1 −1), saved to the file on disk, omega dev reloads, Rerun from step 2 runs the new code and the
//     answer changes (Ada → ADA); Undo puts the file back byte for byte. At rest the workspace stays within 14 controls.
//  4. Edit code, a save that does not load (typed as a person types it, at the end of a line): the editor says the new
//     code did not load with the syntax error, never that it loaded; no rerun is offered; the editor keeps showing
//     chargeCard (the code just broken, to fix it there); Undo puts the file back byte for byte and the code loads.
//  5. Edit code in a CRLF file (Windows, git autocrlf): a one-line change is reviewed as +1 −1 and the file keeps CRLF
//     on every line after Save; Undo puts it back byte for byte.
// Shots at 1440 and 390, light and dark, go to the lane's evidence folder (STUDIO_U2_EVIDENCE).

import { readFileSync, writeFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import { AT_REST_BUDGET, density } from "./density.js";
import {
  e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";
import { clickStepRow, evidenceDir, filledButtons, shoot } from "./u2-support.js";

const card = (id: string) => `[data-testid="studio-node"][data-node-id="${id}"]`;
/** Route's instructions as router.ts writes them, and the line added to them from the gear. */
const WRITTEN = 'Answer with exactly {"route":"fast"} or {"route":"slow"}.';
const ADDED = "Settings saved from the gear.";
/** Every string inside a JSON value (a call's messages hold the instructions somewhere in them). */
const stringsOf = (value: unknown): string[] => typeof value === "string" ? [value]
  : Array.isArray(value) ? value.flatMap(stringsOf) : value !== null && typeof value === "object" ? Object.values(value).flatMap(stringsOf) : [];

describe.each(e2eEngines())("U4 S2-EDIT settings, edit and rerun, edit code in %s (built omega dev; scripted)", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  const contexts: WatchedContext[] = [];
  const counts: Record<string, { readonly count: number; readonly counted: readonly string[] }> = {};
  /** Calm rule 14 in this state, counted as lane Q counts (density.ts; the conversations rail closed, as p14 opens it). */
  async function withinBudget(page: Page, state: string): Promise<void> {
    const found = await density(page);
    counts[state] = found;
    expect(found.count, `${state}: ${found.counted.join(", ")}`).toBeLessThanOrEqual(AT_REST_BUDGET);
  }

  beforeAll(async () => {
    ws = await workspace(`u4-edit-${engine}`);
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts.splice(0)) {
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.violations, "CSP violations").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
    await writeFile(path.join(evidenceDir(), `${engine}-u4-density.json`), `${JSON.stringify(counts, null, 2)}\n`);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(hashRoute: string): Promise<{ page: Page; watched: WatchedContext }> {
    const watched = await watchedContext(browser);
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(dev.link);
    await page.waitForSelector(S.entriesHome);
    await page.evaluate((target) => { window.location.hash = target; }, hashRoute);
    await page.waitForSelector(S.flowNode);
    return { page, watched };
  }
  const runOn = async (entryId: string, input: unknown) => {
    const thread = await dev.api(`/studio/v1/threads`, { entryId });
    return { thread, run: await dev.api(`/studio/v1/threads/${thread.id}/runs`, { input }) };
  };
  const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run");
  /** Clicks the code line holding `needle`, goes to its end and types there, as a person adds to a line. */
  async function typeAtEndOf(page: Page, needle: string, typed: string): Promise<void> {
    await page.locator(".cm-line", { hasText: needle }).first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(typed);
  }
  /** The saved line's state and words. */
  const savedLine = (page: Page) => page.evaluate(() => {
    const line = document.querySelector('[data-testid="code-saved"]');
    return line === null ? "no saved line" : `${line.getAttribute("data-state")}: ${(line as HTMLElement).innerText}`;
  });
  /** Waits for omega dev's worker to load the project again after a file was written behind its back. */
  async function reloadedSince(generation: number): Promise<void> {
    await expect.poll(async () => {
      const worker = (await dev.api("/studio/v1/info")).worker;
      return worker.state === "ready" && worker.generation > generation;
    }, { timeout: 60_000 }).toBe(true);
  }
  const threadRuns = async (threadId: string) => (await dev.api(`/studio/v1/threads/${threadId}/runs`)).runs as any[];
  /** The left column holds the editor and the map pane stays full beside it (nothing overlays the canvas). */
  async function inLeftColumn(page: Page, testId: string): Promise<void> {
    await page.waitForSelector(`[data-testid="story-replaced"] [data-testid="${testId}"]`);
    const map = await page.locator('[data-testid="map-pane"]').boundingBox();
    const editor = await page.locator(`[data-testid="${testId}"]`).boundingBox();
    expect(map!.width).toBeGreaterThan(500);
    expect(editor!.x + editor!.width).toBeLessThanOrEqual(map!.x + 1);
    // No panel beside the map: whatever the editor's own frame is, it sits in the story's column.
    expect(await page.evaluate(() => [...document.querySelectorAll('[data-panel="side"]')].filter((item) => item.closest('[data-testid="story-replaced"]') === null).length)).toBe(0);
  }

  it("Settings for a node: the gear saves a setting, Rerun from this step previews the server's plan, then makes a version", async () => {
    const { thread, run } = await runOn("router", { question: "Which lane?" });
    expect(run.status).toBe("succeeded");
    const { page, watched } = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "succeeded");
    await page.waitForSelector(`${card("route")} [data-testid="node-gear-open"]`);
    expect(await page.locator(`${card("input")} [data-testid="node-gear-open"]`).count()).toBe(0);
    await withinBudget(page, "rest");

    // The list of keys comes only after Save below: however slow it is, a model without a key is not saved.
    let letKeysCome = (): void => {};
    const keysHeld = new Promise<void>((resolve) => { letKeysCome = resolve; });
    await page.route("**/studio/v1/model-keys", async (route) => { await keysHeld; await route.continue(); });
    await page.locator(`${card("route")} [data-testid="node-gear-open"]`).click();
    await inLeftColumn(page, "node-settings");
    expect((await page.locator('[data-testid="node-settings-title"]').innerText()).trim()).toBe("Settings for Route");
    // The box holds the written instructions as its value (selectable, editable), never as greyed placeholder text.
    const box = page.locator('[data-testid="settings-instructions"]');
    await expect.poll(() => box.inputValue()).toBe(WRITTEN);
    expect(await box.getAttribute("placeholder")).toBeNull();
    expect(await page.locator('[data-testid="settings-instructions-change"]').count()).toBe(0);
    // A model with no credential here (the fixture's omega dev has no OpenAI key) is refused in words; nothing is saved.
    await page.locator('[data-testid="settings-model"]').fill("openai:gpt-5");
    await page.locator('[data-testid="settings-save"]').click();
    letKeysCome();
    await expect.poll(() => page.locator('[data-testid="settings-problem"]').innerText())
      .toBe("openai:gpt-5 runs on OpenAI, and no credential for it is set here. Add one first, or pick another model.");
    expect((await dev.api(`/studio/v1/entries/router/presets`)).presets).toHaveLength(0);
    await page.locator('[data-testid="settings-model"]').fill("");
    // One line added as a person adds it: the caret at the end of the text, Enter, then the line typed.
    await box.click();
    await box.evaluate((element) => { const field = element as HTMLTextAreaElement; field.setSelectionRange(field.value.length, field.value.length); });
    await page.keyboard.press("Enter");
    await page.keyboard.type(ADDED);
    expect(await box.inputValue()).toBe(`${WRITTEN}\n${ADDED}`);
    // The changed line is marked under the box, and the count says it in words.
    await expect.poll(() => page.locator('[data-testid="settings-instructions-change"] [data-kind="+"] .code-diff-text').allInnerTexts()).toEqual([ADDED]);
    expect(await page.locator('[data-testid="settings-instructions-change"] [data-kind="-"]').count()).toBe(0);
    await page.locator('[data-testid="settings-temperature"]').fill("0.2");
    expect(await page.locator('[data-testid="node-settings-setting"]').innerText()).toBe("Agent: Router's own agent · changed from code: temperature, instructions (+1 line)");
    expect(await filledButtons(page)).toEqual(["Save as a new agent"]);
    await withinBudget(page, "settings-editing");
    await page.locator('[data-testid="settings-save"]').click();
    await expect.poll(() => page.locator('[data-testid="settings-saved"]').innerText()).toMatch(/^Saved as Route settings v1\. The next turn runs with it\.$/);
    // The setting holds the whole text, and the box still shows it whole.
    const saved = (await dev.api(`/studio/v1/entries/router/presets`)).presets as any[];
    expect(saved.map((preset) => preset.versions.at(-1).config.nodes.route)).toEqual([{ temperature: 0.2, instructions: `${WRITTEN}\n${ADDED}` }]);
    expect(await box.inputValue()).toBe(`${WRITTEN}\n${ADDED}`);
    const lines = page.locator('[data-testid="rerun-from-step"][data-state="ready"] .fork-line');
    await lines.first().waitFor();
    const words = await lines.allInnerTexts();
    expect(words).toContain("Runs again with new settings: Route (setting Route settings v1)");
    expect(words).toContain("Reused from this turn: Input");
    expect(words.at(-1)).toBe("Not rewound: sandbox files, outside services, memory. Model output may differ.");
    // The map previews the plan (§6.5): Route, which runs again with the setting, says Will run; Input says Reused.
    await expect.poll(() => page.locator(`${card("route")} [data-testid="node-status-word"]`).innerText()).toBe("Will run");
    expect(await page.locator(card("route")).getAttribute("data-plan")).toBe("will-run");
    expect(await page.locator(`${card("input")} [data-testid="node-status-word"]`).innerText()).toBe("Reused");
    // The plan is the server's dry run: nothing has run yet.
    expect(await threadRuns(thread.id)).toHaveLength(1);
    expect(await filledButtons(page)).toEqual(["Rerun from step 2"]);
    await withinBudget(page, "settings-plan");
    // P10: no sideways scroll at 390, measured (never hidden).
    expect(await shoot(page, engine, "u4-settings-plan", watched), "u4-settings-plan at 390").toBeLessThanOrEqual(390);
    await page.locator('[data-testid="rerun-confirm"]').click();
    await expect.poll(() => runIdOf(page)).not.toBe(run.id);
    const versionId = runIdOf(page)!;
    await waitForRunStatus(page, "succeeded");
    const version = await dev.api(`/studio/v1/runs/${versionId}`);
    expect(version.lineage).toMatchObject({ relation: "replay", parentRunId: run.id, inheritedNodeIds: expect.arrayContaining(["input"]) });
    expect(version.preset).toMatchObject({ name: "Route settings", version: 1 });
    // Route's call was sent the written instructions with the added line (the edit kept the text it started from).
    const routeCalls = await dev.api(`/studio/v1/runs/${versionId}/calls?nodeId=route`);
    expect(stringsOf(routeCalls).some((text) => text.includes(`${WRITTEN}\n${ADDED}`)), JSON.stringify(routeCalls).slice(0, 2000)).toBe(true);
    expect(JSON.stringify(await dev.api(`/studio/v1/runs/${run.id}/calls?nodeId=route`))).not.toContain(ADDED);
    // Input made no call (it was reused).
    expect((await dev.api(`/studio/v1/runs/${versionId}/calls?nodeId=input`)).calls ?? []).toHaveLength(0);
    // A version of the one turn, never a new turn.
    await expect.poll(() => page.locator('[data-testid="turn"]').count()).toBe(1);
    await expect.poll(async () => (await page.locator(`[data-testid="turn"][data-run-id="${versionId}"] [data-testid="turn-versions"]`).innerText()).replace(/\s+/g, " "))
      .toMatch(/Branch 2 of 2 Replay( from the start| after step \d+)?$/);
    // The next turn is sent with the setting, and the composer says so (calm rule 11).
    expect(await page.locator('[data-testid="story"]').innerText()).toContain("Next run uses Route settings");
  }, 150_000);

  it("rerunning Route with new settings names the exact replay origin", async () => {
    const { thread, run } = await runOn("router", { question: "Which lane?" });
    const { page } = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "succeeded");
    await page.locator(`${card("route")} [data-testid="node-gear-open"]`).click();
    await page.getByTestId("settings-instructions").fill(`${WRITTEN}\n${ADDED}`);
    await page.getByTestId("settings-save").click();
    const rerun = page.locator('[data-testid="rerun-from-step"][data-state="ready"]').getByTestId("rerun-confirm");
    expect(await rerun.innerText()).toBe("Rerun from step 2");
    const original = await dev.api<StudioRunView>(`/studio/v1/runs/${encodeURIComponent(run.id)}`);
    const origin = [...original.checkpoints].reverse().find((point) => point.phase === "after_superstep" && point.nextNodeIds.includes("route"));
    expect(origin).toBeDefined();
    await rerun.click();
    await expect.poll(() => runIdOf(page)).not.toBe(run.id);
    await waitForRunStatus(page, "succeeded");
    const branch = page.locator(`[data-testid="turn"][data-run-id="${runIdOf(page)}"]`).getByTestId("turn-versions");
    await expect.poll(async () => (await branch.innerText()).replace(/\s+/g, " ").trim()).toBe(`Branch 2 of 2 Replay after step ${origin!.superstep + 1}`);
  }, 90_000);

  it("Edit output and continue in the left column, and Rerun from here with no edit, are versions of the turn", async () => {
    const { thread, run } = await runOn("router", { question: "Edit me" });
    const { page } = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "succeeded");
    await clickStepRow(page, run.id, "route");
    await page.locator('[data-testid="node-fork-edit"]').click();
    await inLeftColumn(page, "fork-panel");
    await page.getByRole("button", { name: "View as JSON" }).click();
    await page.waitForSelector('[data-testid="fork-editor"][data-state="ready"]');
    const output = JSON.parse(await page.locator(".cm-content").innerText());
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(JSON.stringify({ ...output, content: JSON.stringify({ route: "slow" }) }, null, 2));
    await page.locator('[data-testid="fork-preview"]').click();
    await page.locator('[data-testid="fork-preview-lines"][data-state="ready"] .fork-line').first().waitFor();
    await page.locator('[data-testid="fork-confirm"]').click();
    await expect.poll(() => runIdOf(page)).not.toBe(run.id);
    await waitForRunStatus(page, "succeeded");
    const forked = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    expect(forked.lineage).toMatchObject({ relation: "fork", parentRunId: run.id, editedNodeIds: ["route"] });
    // Rerun from here (no edit), from the step about to run Route on the run it came from.
    await page.evaluate((target) => { window.location.hash = target; }, `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}`);
    await waitForRunStatus(page, "succeeded");
    await clickStepRow(page, run.id, "route");
    await page.locator('[data-testid="step-menu"]').click();
    await page.locator('[data-testid="node-fork-replay"]').click();
    await inLeftColumn(page, "fork-panel");
    await page.locator('[data-testid="fork-preview-lines"][data-state="ready"] .fork-line').first().waitFor();
    await page.locator('[data-testid="fork-confirm"]').click();
    await expect.poll(() => runIdOf(page)).not.toBe(run.id);
    await waitForRunStatus(page, "succeeded");
    const replayed = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    expect(replayed.lineage).toMatchObject({ relation: "replay", parentRunId: run.id });
    // Three runs on the thread, one turn on the page (its versions).
    expect(await threadRuns(thread.id)).toHaveLength(3);
    await expect.poll(() => page.locator('[data-testid="turn"]').count()).toBe(1);
  }, 150_000);

  it("Edit code: a saved change to chargeCard reloads omega dev, Rerun from this step changes the answer, Undo puts the file back", async () => {
    const file = path.join(ws.project, "entries", "checkout.ts");
    const original = readFileSync(file, "utf8");
    const { thread, run } = await runOn("checkout", { customer: { name: "Ada" }, items: [{ sku: "mug", qty: 2 }], priority: "normal" });
    expect(run.status).toBe("succeeded");
    expect(JSON.stringify(run.output)).toContain('"customer":"Ada"');
    const { page, watched } = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}&node=charge`);
    await waitForRunStatus(page, "succeeded");
    await page.locator(`${card("charge")} [data-testid="node-code"]`).click();
    await inLeftColumn(page, "code-editor");
    await page.waitForSelector('[data-testid="code-box"][data-state="ready"]');
    const where = await page.locator('[data-testid="code-editor-where"]').innerText();
    expect(where).toMatch(/^tool chargeCard in entries\/checkout\.ts, lines \d+ to \d+$/);
    const source = await dev.api(`/studio/v1/entries/checkout/nodes/charge/source`);
    const region = source.content.slice(source.range.start, source.range.end) as string;
    expect(await page.locator(".cm-content").innerText()).toContain('customer: args.customer?.name ?? ""');
    await page.locator(".cm-content").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(region.replace('customer: args.customer?.name ?? ""', 'customer: (args.customer?.name ?? "").toUpperCase()'));
    await page.locator('[data-testid="code-review"]').click();
    expect(await page.locator('[data-testid="code-diff-count"]').innerText()).toBe("entries/checkout.ts · +1 −1 lines");
    await withinBudget(page, "code-diff");
    // P10: no sideways scroll at 390, measured (never hidden).
    expect(await shoot(page, engine, "u4-code-diff", watched), "u4-code-diff at 390").toBeLessThanOrEqual(390);
    // Nothing is written before Save.
    expect(readFileSync(file, "utf8")).toBe(original);
    await page.locator('[data-testid="code-save"]').click();
    await page.waitForSelector('[data-testid="code-saved"][data-reloaded="true"]', { timeout: 60_000 });
    expect(readFileSync(file, "utf8")).toBe(original.replace('customer: args.customer?.name ?? ""', 'customer: (args.customer?.name ?? "").toUpperCase()'));
    const lines = page.locator('[data-testid="rerun-from-step"][data-state="ready"] .fork-line');
    await lines.first().waitFor({ timeout: 30_000 });
    expect(await lines.allInnerTexts()).toContain("Reused from this turn: Input");
    expect(await threadRuns(thread.id)).toHaveLength(1);
    expect(await filledButtons(page)).toEqual(["Rerun from step 2"]);
    await withinBudget(page, "code-plan");
    await page.locator('[data-testid="rerun-confirm"]').click();
    await expect.poll(() => runIdOf(page)).not.toBe(run.id);
    await waitForRunStatus(page, "succeeded");
    const rerun = await dev.api(`/studio/v1/runs/${runIdOf(page)}`);
    expect(rerun.lineage).toMatchObject({ relation: "replay", parentRunId: run.id });
    // The code edit changed the answer; the turn it came from keeps its own.
    expect(JSON.stringify(rerun.output)).toContain('"customer":"ADA"');
    expect(JSON.stringify((await dev.api(`/studio/v1/runs/${run.id}`)).output)).toContain('"customer":"Ada"');
    // P10: no sideways scroll at 390, measured (never hidden).
    expect(await shoot(page, engine, "u4-code-rerun", watched), "u4-code-rerun at 390").toBeLessThanOrEqual(390);
    // Undo puts back exactly what Studio's save replaced.
    await page.evaluate((target) => { window.location.hash = target; },
      `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(runIdOf(page)!)}&node=charge&tab=code`);
    await page.waitForSelector('[data-testid="code-undo"]');
    await page.locator('[data-testid="code-undo"]').click();
    await expect.poll(() => readFileSync(file, "utf8"), { timeout: 15_000 }).toBe(original);
    const said = () => page.evaluate(() => {
      const line = document.querySelector('[data-testid="code-saved"]');
      return line === null ? "no saved line" : `${line.getAttribute("data-reloaded")}: ${(line as HTMLElement).innerText}`;
    });
    await expect.poll(said, { timeout: 60_000 }).toMatch(/^true: Put back entries\/checkout\.ts \(\+1 −1\)\. omega dev loaded the new code\.$/);
  }, 240_000);

  it("Edit code, a save that does not load: the error in words, no rerun, the broken code kept in view, and Undo recovers", async () => {
    const file = path.join(ws.project, "entries", "checkout.ts");
    const original = readFileSync(file, "utf8");
    const { thread, run } = await runOn("checkout", { customer: { name: "Bo" }, items: [{ sku: "mug", qty: 1 }], priority: "normal" });
    expect(run.status).toBe("succeeded");
    const { page, watched } = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}&node=charge`);
    await waitForRunStatus(page, "succeeded");
    await page.locator(`${card("charge")} [data-testid="node-code"]`).click();
    await inLeftColumn(page, "code-editor");
    await page.waitForSelector('[data-testid="code-box"][data-state="ready"]');
    const title = await page.locator('[data-testid="code-editor-title"]').innerText();
    const where = await page.locator('[data-testid="code-editor-where"]').innerText();
    expect(where).toMatch(/^tool chargeCard in entries\/checkout\.ts, lines \d+ to \d+$/);
    try {
      await typeAtEndOf(page, "charged: true", " ((( broken");
      await page.locator('[data-testid="code-review"]').click();
      expect(await page.locator('[data-testid="code-diff-count"]').innerText()).toBe("entries/checkout.ts · +1 −1 lines");
      await page.locator('[data-testid="code-save"]').click();
      await expect.poll(() => readFileSync(file, "utf8").includes("((( broken"), { timeout: 15_000 }).toBe(true);
      // omega dev reloads and checkout does not load: said as it is, with the error by line, never "loaded".
      await page.waitForSelector('[data-testid="code-saved"][data-state="not-loaded"]', { timeout: 60_000 });
      await expect.poll(() => savedLine(page), { timeout: 30_000 })
        .toMatch(/^not-loaded: Saved entries\/checkout\.ts \(\+1 −1\)\. The new code did not load: Syntax error at line \d+.*Fix it here and save again, or undo the save\.$/s);
      expect(await page.locator('[data-testid="code-saved"]').getAttribute("data-reloaded")).toBe("false");
      expect(await savedLine(page)).not.toContain("loaded the new code");
      // Nothing to rerun on code that does not load.
      expect(await page.locator('[data-testid="rerun-from-step"]').count()).toBe(0);
      expect(await page.locator('[data-testid="rerun-confirm"]').count()).toBe(0);
      // The editor still shows the code just broken (chargeCard, the same lines), named as before (no id).
      expect(await page.locator('[data-testid="code-editor-where"]').innerText()).toBe(where);
      expect(await page.locator('[data-testid="code-editor-title"]').innerText()).toBe(title);
      expect(await page.locator(".cm-content").innerText()).toContain("((( broken");
      expect(await page.locator('[data-testid="cannot-run"][data-cause="code"]').count()).toBe(1);
      await withinBudget(page, "code-not-loaded");
      // P10: no sideways scroll at 390, measured (never hidden).
      expect(await shoot(page, engine, "u4-code-not-loaded", watched), "u4-code-not-loaded at 390").toBeLessThanOrEqual(390);
      // Undo takes the broken save back although the entry has no graph now, byte for byte, and the code loads again.
      await page.locator('[data-testid="code-undo"]').click();
      await expect.poll(() => readFileSync(file, "utf8"), { timeout: 15_000 }).toBe(original);
      await expect.poll(() => savedLine(page), { timeout: 60_000 }).toBe("loaded: Put back entries/checkout.ts (+1 −1). omega dev loaded the new code.");
      expect(await page.locator('[data-testid="code-editor-where"]').innerText()).toBe(where);
      await page.locator('[data-testid="rerun-from-step"][data-state="ready"]').waitFor({ timeout: 30_000 });
      expect(await threadRuns(thread.id)).toHaveLength(1);
    } finally {
      if (readFileSync(file, "utf8") !== original) {
        const generation = (await dev.api("/studio/v1/info")).worker.generation;
        writeFileSync(file, original);
        await reloadedSince(generation);
      }
    }
  }, 240_000);

  it("Edit code in a CRLF file: a one-line change is +1 −1, the file keeps CRLF on every line, and Undo puts it back", async () => {
    const file = path.join(ws.project, "entries", "checkout.ts");
    const original = readFileSync(file, "utf8");
    const crlf = original.replace(/\r?\n/g, "\r\n");
    const bareLf = (text: string) => (text.match(/(^|[^\r])\n/g) ?? []).length;
    const generation = (await dev.api("/studio/v1/info")).worker.generation;
    writeFileSync(file, crlf);
    try {
      await reloadedSince(generation);
      const { thread, run } = await runOn("checkout", { customer: { name: "Cy" }, items: [{ sku: "mug", qty: 1 }], priority: "normal" });
      expect(run.status).toBe("succeeded");
      const { page } = await openPage(`#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}&node=charge`);
      await waitForRunStatus(page, "succeeded");
      await page.locator(`${card("charge")} [data-testid="node-code"]`).click();
      await page.waitForSelector('[data-testid="code-box"][data-state="ready"]');
      await typeAtEndOf(page, "charged: true", " // one line");
      await page.locator('[data-testid="code-review"]').click();
      expect(await page.locator('[data-testid="code-diff-count"]').innerText()).toBe("entries/checkout.ts · +1 −1 lines");
      expect(await page.locator('[data-testid="code-diff"] [data-kind="+"] .code-diff-text').allInnerTexts()).toEqual([expect.stringContaining("// one line")]);
      await page.locator('[data-testid="code-save"]').click();
      await page.waitForSelector('[data-testid="code-saved"][data-reloaded="true"]', { timeout: 60_000 });
      const disk = readFileSync(file, "utf8");
      expect(bareLf(disk)).toBe(0);
      expect((disk.match(/\r\n/g) ?? []).length).toBe((crlf.match(/\r\n/g) ?? []).length);
      expect(disk).toBe(crlf.replace("lines };\r\n", "lines }; // one line\r\n"));
      await page.locator('[data-testid="code-undo"]').click();
      await expect.poll(() => readFileSync(file, "utf8"), { timeout: 15_000 }).toBe(crlf);
      await expect.poll(() => savedLine(page), { timeout: 60_000 }).toBe("loaded: Put back entries/checkout.ts (+1 −1). omega dev loaded the new code.");
    } finally {
      const before = (await dev.api("/studio/v1/info")).worker.generation;
      writeFileSync(file, original);
      await reloadedSince(before);
    }
  }, 240_000);
});
