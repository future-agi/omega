// The six-verb checklist (STUDIO-10X §15.1) on the merged build, one flow per verb, in a real browser against the
// BUILT `omega dev`, on a copy of the Studio fixture project with one more entry, `triage`: input -> triage (an agent)
// -> final. Its model is a function model (scripted, deterministic, keyless): it answers about an order and names the
// order id only when its instructions ask for it, and reports token usage. The flows build on each other in order:
//   Run      ask a question from the input form; the answer is on the final node.
//   See      the triage step's Calls: the model, its tokens, the prompt it saw (instructions and question).
//   Change   a setting made in the Settings sheet (instructions; no source file changes), chosen there for the next turns: the
//            answer now names the order id.
//   Rerun    from a checkpoint: triage's story row opens its step view, whose "Edit output and continue" edits triage's output
//            at its step; read the dry-run plan, fork; the new run continues from the edit, and the story says it is a
//            version of turn 1, a fork of Branch 1 (the run bar's lineage note gave way to the story, lane U2).
//   Keep     the step goes into a dataset from the node panel (a test case), and the setting is a versioned preset.
//   Compare  an experiment as written and one under the setting, on those tests with the check "Answer mentions
//            A-1001": Compare says Better, by the checks, test by test (core's compareWorkflowEvalRuns, server-side).
// Then an `omega init` scaffold, served as `omega init` wrote it: its workflow's agent step runs (no "contract
// blocked") up to its approval, which a person approves on the story's decision card; its agent entry chats.
// Every non-loopback request is aborted and recorded (there must be none). Screenshots go to STUDIO_E2E_ARTIFACTS.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import {
  calmViolations, fillRawInput, openEntry, STUDIO_SELECTORS as S, waitForRunStatus
} from "../src/testing/page-objects.js";
import {
  artifactsDir, CLI, e2eEngines, launchEngine, linkProjectModules, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";
import { clickStepRow } from "./u2-support.js";

const TRIAGE = `// triage: input -> triage (agent) -> final. The model (scripted, deterministic) names the order id only when its
// instructions ask for it, and reports 21 input and 7 output tokens.
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";

const text = (content) => typeof content === "string" ? content : content.map((part) => ("text" in part ? part.text : "")).join("");
const model = functionModel({
  id: "triage-function-deterministic",
  respond: async (request) => {
    const system = text(request.messages.find((message) => message.role === "system")?.content ?? "");
    const asked = text(request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "");
    const order = asked.match(/[A-Z]-\\d+/)?.[0] ?? "unknown";
    const content = system.includes("name the order id") ? \`Order \${order} is on its way.\` : "Your order is on its way.";
    return { content, usage: { inputTokens: 21, outputTokens: 7 } };
  }
});
const triageAgent = agent({ id: "triage-agent", name: "Triage", model: model.id, instructions: "Answer the customer about their order.", memory: false });
export const workflow = defineWorkflow({ id: "triage", name: "Triage", steps: [inputStep("input"), agentStep("triage", triageAgent), outputStep("final")] });
export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
`;
const SOURCE_INSTRUCTIONS = "Answer the customer about their order.";
const PRECISE = "Answer the customer about their order. Always name the order id.";
const QUESTION = "Where is order A-1001?";
const AS_WRITTEN_ANSWER = "Your order is on its way.";
const PRECISE_ANSWER = "Order A-1001 is on its way.";

const P = {
  picker: '[data-testid="preset-picker"]', open: '[data-testid="presets-open"]', sheet: '[data-testid="preset-sheet"]',
  close: '[data-testid="preset-sheet-close"]', row: (name: string) => `[data-testid="preset-row"]:has(.preset-row-name:text-is("${name}"))`,
  newPreset: '[data-testid="preset-new"]', name: '[data-testid="preset-name"]', instructions: '[data-testid="preset-instructions"]',
  save: '[data-testid="preset-save"]', detail: '[data-testid="preset-detail"]'
} as const;
const D = {
  addOpen: '[data-testid="dataset-add-open"]', name: '[data-testid="dataset-name"]', addSave: '[data-testid="dataset-add-save"]',
  added: '[data-testid="dataset-added"]', open: '[data-testid="datasets-open"]', sheet: '[data-testid="datasets-sheet"]',
  close: '[data-testid="datasets-sheet-close"]', preset: '[data-testid="experiment-preset"]',
  judge: (id: string) => `[data-testid="experiment-judge"][data-judge="${id}"]`,
  judgeText: (id: string) => `[data-testid="experiment-judge-text"][data-judge="${id}"]`,
  start: '[data-testid="experiment-start"]', experiment: '[data-testid="experiment"]', back: '[data-testid="experiment-back"]'
} as const;
const C = {
  with: '[data-testid="compare-with"]', comparison: '[data-testid="comparison"]', verdict: '[data-testid="compare-verdict"]',
  row: '[data-testid="compare-row"]'
} as const;

const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

function addTriage(project: string): void {
  writeFileSync(path.join(project, "entries", "triage.ts"), TRIAGE);
  const manifestPath = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  manifest.entries.push({
    id: "triage", kind: "workflow", module: "./entries/triage.ts", export: "workflow", label: "Triage",
    inputSchema: { type: "object", properties: { question: { type: "string", title: "Question" } }, required: ["question"] }
  });
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Opens a node's step view (the story's column): its calls are listed there whole, under "LLM calls (N)" (S2-TRACE). */
async function openCalls(page: Page, nodeId: string): Promise<void> {
  await page.locator(S.node(nodeId)).click();
  await page.waitForSelector(`${S.stepView}[data-node-id="${nodeId}"]`);
  await page.waitForSelector(S.nodeCalls);
}

/** The final node's output as the page shows it (its step view's What it did); the story comes back after. */
async function finalAnswer(page: Page): Promise<string> {
  await page.locator(S.node("final")).click();
  await page.waitForSelector(`${S.stepView}[data-node-id="final"] [data-testid="step-did"]`);
  const text = await page.locator('[data-testid="step-did"]').innerText();
  await page.locator(S.stepViewBack).click();
  return text;
}

async function askTriage(page: Page, link: string, question: string): Promise<string> {
  await page.goto(`${link.split("#")[0]}#/e/triage`);
  await page.waitForSelector(S.flowNode);
  await page.locator(S.field("/question")).fill(question);
  await page.locator(S.runSubmit).click();
  await expect.poll(() => runIdOf(page), { timeout: 15_000 }).not.toBe("");
  await waitForRunStatus(page, "succeeded");
  return runIdOf(page);
}

async function settle(dev: DevServer, id: string): Promise<{ status: string; results: Array<{ passed: boolean | null }> }> {
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 200))) {
    const experiment = await dev.api(`/studio/v1/experiments/${encodeURIComponent(id)}`);
    if (experiment.status !== "running") return experiment;
  }
  throw new Error(`experiment ${id} did not end`);
}

describe.each(e2eEngines())("L0 six verbs in %s: Run, See, Change, Rerun, Keep, Compare (built omega dev; triage's model is scripted, deterministic)",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let watched: WatchedContext;
    let page: Page;
    let firstRunId = "";
    let presetId = "";
    let sources: string[] = [];
    const sourceFiles = () => [path.join(ws.project, "entries", "triage.ts"), path.join(ws.project, "omega.studio.json")];
    const shot = (name: string) => page.screenshot({ path: path.join(artifactsDir(), `l0-${name}-${engine}.png`), caret: "initial" });
    const clean = async () => {
      expect(await calmViolations(page)).toEqual([]);
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    };

    beforeAll(async () => {
      ws = await workspace(`six-verbs-${engine}`);
      addTriage(ws.project);
      sources = sourceFiles().map(sha);
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
      watched = await watchedContext(browser);
      page = await watched.context.newPage();
    }, 120_000);

    afterAll(async () => {
      dev?.child.kill("SIGKILL");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    }, 60_000);

    it("Run: a question from the input form; the answer is on the final node, as the stored run has it", async () => {
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "triage");
      firstRunId = await askTriage(page, dev.link, QUESTION);
      expect(await finalAnswer(page)).toContain(AS_WRITTEN_ANSWER);
      const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(firstRunId)}`);
      expect(run.status).toBe("succeeded");
      expect(JSON.stringify(run.steps.find((step: { nodeId: string }) => step.nodeId === "final").output)).toContain(AS_WRITTEN_ANSWER);
      await shot("run");
      await clean();
    }, 90_000);

    it("See: the triage step's Calls name the model, its tokens and the prompt it saw (the instructions, then the question)", async () => {
      await openCalls(page, "triage");
      const call = page.locator(S.call("model")).first();
      await call.waitFor();
      expect(await call.getAttribute("data-name")).toBe("triage-function-deterministic");
      expect(await call.locator('[data-testid="call-summary"]').textContent()).toContain("21 in · 7 out tokens");
      await call.locator('[data-testid="call-head"]').click();
      const messages = call.locator('[data-testid="prompt-message"]');
      await messages.first().waitFor();
      expect(await messages.nth(0).getAttribute("data-role")).toBe("system");
      expect(await messages.nth(0).textContent()).toContain(SOURCE_INSTRUCTIONS);
      expect(await messages.last().textContent()).toContain("A-1001");
      // The server's record says the same.
      const calls = await dev.api(`/studio/v1/runs/${encodeURIComponent(firstRunId)}/calls?nodeId=triage`);
      const model = calls.calls.find((item: { kind: string }) => item.kind === "model");
      expect(model.call.usage).toMatchObject({ inputTokens: 21, outputTokens: 7 });
      await shot("see");
      await clean();
    }, 90_000);

    it("Change: a setting made in the Settings sheet (instructions), chosen there for the next turns, changes the answer; no source file changed", async () => {
      await page.goto(`${dev.link.split("#")[0]}#/e/triage`);
      // A new conversation has no answer (no ⋯) yet: its Change settings link opens the sheet.
      await page.waitForSelector('[data-testid="story-action-settings"]');
      await page.locator('[data-testid="story-action-settings"]').click();
      await page.waitForSelector(P.sheet);
      await page.locator('[data-testid="preset-row"]').first().click();
      await page.locator(P.newPreset).click();
      await page.locator(P.name).fill("Precise");
      await page.locator(P.instructions).fill(PRECISE);
      await page.locator(P.save).click();
      await page.waitForSelector(`${P.detail} .section-title:text-is("Precise")`);
      await shot("change-sheet");
      // Made in the sheet, it is the one chosen for the next turns, and the composer says so (calm rule 11).
      await page.locator(P.close).click();
      const catalog = await dev.api<{ presets: Array<{ id: string; name: string; activeVersion: number }> }>("/studio/v1/entries/triage/presets");
      presetId = catalog.presets.find((preset) => preset.name === "Precise")!.id;
      await expect.poll(() => page.locator('[data-testid="run-note"]').textContent()).toContain("Next run uses Precise");
      const runId = await askTriage(page, dev.link, QUESTION);
      expect(await finalAnswer(page)).toContain(PRECISE_ANSWER);
      expect((await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`)).preset).toEqual({ id: presetId, name: "Precise", version: 1 });
      expect(sourceFiles().map(sha)).toEqual(sources);
      await shot("change");
      await clean();
    }, 90_000);

    it("Rerun: from a checkpoint, edit triage's output, read the dry-run plan, fork; the new run continues from the edit and names its parent",
      async () => {
        await page.goto(`${dev.link.split("#")[0]}#/e/triage?run=${encodeURIComponent(firstRunId)}`);
        await waitForRunStatus(page, "succeeded");
        const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(firstRunId)}`);
        const index = run.checkpoints.findIndex((checkpoint: { state?: { nodes?: Record<string, unknown> } }) =>
          checkpoint.state?.nodes?.triage !== undefined);
        expect(index).toBeGreaterThan(0);
        // The step strip is gone (STUDIO-10X §12.3): triage's row in the story opens its panel at the step it finished in.
        await clickStepRow(page, firstRunId, "triage");
        await page.locator('[data-testid="node-fork-edit"]').click();
        await page.getByRole("button", { name: "View as JSON" }).click();
        await page.waitForSelector('[data-testid="fork-editor"][data-state="ready"]');
        const output = JSON.parse(await page.locator(".cm-content").innerText()) as { content: string };
        expect(output.content).toBe(AS_WRITTEN_ANSWER);
        await page.locator(".cm-content").click();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.press("Backspace");
        await page.keyboard.insertText(JSON.stringify({ ...output, content: "Order A-1001 ships on Friday." }, null, 2));
        await page.locator('[data-testid="fork-preview"]').click();
        const lines = page.locator('[data-testid="fork-preview-lines"][data-state="ready"] .fork-line');
        await lines.first().waitFor();
        const plan = await lines.allInnerTexts();
        expect(plan).toContain("Reused from this turn: Input, Triage");
        expect(plan.some((line) => line.includes("Final"))).toBe(true);
        await shot("rerun-plan");
        await page.locator('[data-testid="fork-confirm"]').click();
        await expect.poll(() => runIdOf(page)).not.toBe(firstRunId);
        await waitForRunStatus(page, "succeeded");
        const forked = await dev.api(`/studio/v1/runs/${encodeURIComponent(runIdOf(page))}`);
        expect(forked.lineage).toMatchObject({ relation: "fork", parentRunId: firstRunId, editedNodeIds: ["triage"] });
        expect(JSON.stringify(forked.steps.find((step: { nodeId: string }) => step.nodeId === "final").output)).toContain("ships on Friday");
        expect(await finalAnswer(page)).toContain("Order A-1001 ships on Friday.");
        // The story names what the new run is: turn 1's Branch 2 of 2, named by the edited field and its step, not its value.
        const versions = page.locator(`[data-testid="turn"][data-run-id="${runIdOf(page)}"] [data-testid="turn-versions"]`);
        await expect.poll(async () => (await versions.count()) > 0 ? (await versions.innerText()).replace(/\s+/g, " ") : "").toMatch(/Branch 2 of 2 Fork: content changed at Triage/);
        await shot("rerun");
        await clean();
      }, 90_000);

    it("Keep: the triage step is kept as a test from its step view (in .omega/studio/datasets); the setting is a versioned preset",
      async () => {
        await page.goto(`${dev.link.split("#")[0]}#/e/triage?run=${encodeURIComponent(firstRunId)}`);
        await waitForRunStatus(page, "succeeded");
        await page.locator(S.node("triage")).click();
        await page.waitForSelector(`${S.stepView}[data-node-id="triage"]`);
        await page.locator(D.addOpen).click();
        await page.locator(D.name).fill("orders");
        await page.locator(D.addSave).click();
        await page.waitForSelector(`${D.added}:text-is("Kept in orders · 1 test")`);
        const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(firstRunId)}`);
        const dataset = await dev.api("/studio/v1/datasets/orders");
        expect(dataset.rows).toHaveLength(1);
        // The test is the step's turn (verdict S1-r9 #2): what the agent was asked and the answer it gave, so Run tests sends
        // the agent the same question again.
        expect(dataset.rows[0]).toMatchObject({ input: { question: QUESTION }, output: run.output, source: { runId: firstRunId, nodeId: "triage" } });
        const file = path.join(ws.project, ".omega", "studio", "datasets", "orders.jsonl");
        expect(readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual(dataset.rows);
        const preset = await dev.api(`/studio/v1/entries/triage/presets`);
        expect(preset.presets.find((item: { id: string }) => item.id === presetId)).toMatchObject({ name: "Precise", activeVersion: 1 });
        await shot("keep");
        await clean();
      }, 90_000);

    it("Compare: an experiment as written and one under the setting, by the check 'the output contains A-1001': Better, row by row", async () => {
      // A second case, written by hand (the first came from the step in Keep).
      await dev.api("/studio/v1/datasets/orders/rows", { input: { question: "Has A-1001 shipped?" } });
      await page.goto(`${dev.link.split("#")[0]}#/e/triage`);
      await page.waitForSelector('[data-testid="story-action-tests"]');
      await page.locator('[data-testid="story-action-tests"]').click();
      await page.waitForSelector(D.sheet);
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="dataset-row"]').length === 2);
      const runExperiment = async (preset: string) => {
        await page.waitForSelector(`${D.preset} option[value="${preset}"]`, { state: "attached" });
        await page.locator(D.preset).selectOption(preset);
        await page.locator(D.judge("output-contains")).check();
        await page.locator(D.judgeText("output-contains")).fill("A-1001");
        await page.locator(D.start).click();
        await page.waitForSelector(D.experiment);
        const id = (await page.locator(D.experiment).getAttribute("data-experiment-id"))!;
        await page.waitForSelector(`${D.experiment}[data-status="completed"]`, { timeout: 60_000 });
        return settle(dev, id).then((experiment) => ({ id, experiment }));
      };
      const asWritten = await runExperiment("");
      expect(asWritten.experiment.results.map((result) => result.passed)).toEqual([false, false]);
      await page.locator(D.back).click();
      const precise = await runExperiment(presetId);
      expect(precise.experiment.results.map((result) => result.passed)).toEqual([true, true]);
      await page.waitForSelector(`${C.with} option[value="${asWritten.id}"]`, { state: "attached" });
      await page.locator(C.with).selectOption(asWritten.id);
      await page.waitForSelector(C.comparison);
      expect(await page.locator(C.comparison).getAttribute("data-verdict")).toBe("better");
      expect(await page.locator(C.verdict).innerText()).toMatch(/^Better than /);
      expect(await page.locator(C.row).evaluateAll((rows) => rows.map((row) => row.getAttribute("data-direction")))).toEqual(["improved", "improved"]);
      // The page says what the server computed with core's compareWorkflowEvalRuns.
      const comparison = await dev.api(`/studio/v1/experiments/${encodeURIComponent(precise.id)}/compare?baseline=${encodeURIComponent(asWritten.id)}`);
      expect(comparison).toMatchObject({ verdict: "better", baselinePreset: null, candidatePreset: { id: presetId, name: "Precise", version: 1 } });
      expect(comparison.changes.find((change: { id: string }) => change.id === "coverage.passedCases")).toMatchObject({ from: 0, to: 2 });
      expect(await page.locator('[data-testid="compare-checks"] li[data-change="coverage.passedCases"]').innerText()).toBe("Tests passing 0 → 2");
      // Nothing in the sheet runs off its side.
      expect(await page.locator(".preset-main").evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      expect(await page.locator('[data-testid="dataset-file"]').innerText()).toBe(".omega/studio/datasets/orders.jsonl");
      await shot("compare");
      await clean();
    }, 180_000);

    it("opens the exact source assistant for Triage", async () => {
      const page = await watched.context.newPage();
      try {
        await page.goto(dev.link);
        await page.locator(S.entriesHome).waitFor();
        await page.locator(S.entryRow("triage")).click();
        await page.getByTestId("story-action-settings").click();
        const savedRow = page.locator(P.row("Precise"));
        await savedRow.click();
        const saved = page.locator(P.detail);
        expect(await saved.getByRole("heading").allTextContents()).toEqual(["Precise"]);
        expect(await saved.getAttribute("data-preset-id")).toBe(presetId);

        const title = "Triage's own agent · default";
        const row = page.locator(P.row(title));
        await row.click();
        const detail = page.getByTestId("preset-as-written");
        expect(await detail.getByRole("heading").allTextContents()).toEqual([title]);
        expect(await row.getAttribute("aria-pressed")).toBe("true");
        expect(await row.getAttribute("data-preset-id")).toBe("");
        expect(await detail.locator(".preset-text").allTextContents()).toEqual([SOURCE_INSTRUCTIONS]);
        await page.locator(P.close).click();
      } finally {
        await page.close();
      }
    }, 60_000);

    it("names the Triage fork by the exact edited field and step", async () => {
      const page = await watched.context.newPage();
      try {
        await page.goto(dev.link);
        await page.locator(S.entriesHome).waitFor();
        const source = await askTriage(page, dev.link, QUESTION);
        await clickStepRow(page, source, "triage");
        await page.getByTestId("node-fork-edit").click();
        await page.getByRole("button", { name: "View as JSON" }).click();
        await page.locator('[data-testid="fork-editor"][data-state="ready"]').waitFor();
        const output = JSON.parse(await page.locator(".cm-content").innerText()) as { content: string };
        await page.locator(".cm-content").click();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.insertText(JSON.stringify({ ...output, content: "Order A-1001 ships on Friday." }));
        await page.getByTestId("fork-preview").click();
        await page.locator('[data-testid="fork-preview-lines"][data-state="ready"]').waitFor();
        await page.getByTestId("fork-confirm").click();
        await expect.poll(() => runIdOf(page)).not.toBe(source);
        await waitForRunStatus(page, "succeeded");
        const branch = page.locator(`[data-testid="turn"][data-run-id="${runIdOf(page)}"]`).getByTestId("turn-versions");
        await expect.poll(async () => (await branch.innerText()).replace(/\s+/g, " ").trim()).toBe("Branch 2 of 2 Fork: content changed at Triage Back to original");
      } finally {
        await page.close();
      }
    }, 90_000);
  });

describe.each(e2eEngines())("L0 an omega init scaffold in %s: its workflow runs its tools up to its approval; its agent chats (echo model)",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let watched: WatchedContext;
    let page: Page;
    let project = "";

    beforeAll(async () => {
      ws = await workspace(`init-${engine}`);
      project = path.join(ws.dir, "scaffold");
      const init = spawn(process.execPath, [CLI, "init", project, "--model", "echo"], { cwd: ws.dir, env: ws.env, stdio: "ignore" });
      const code = await new Promise<number | null>((resolve) => init.once("exit", resolve));
      expect(code).toBe(0);
      // `omega init` wrote a package.json that names @omega/core; this checkout's packages stand in for an install.
      linkProjectModules(project);
      dev = await startDev(project, ws.env);
      browser = await launchEngine(engine, ws.env);
      watched = await watchedContext(browser);
      page = await watched.context.newPage();
    }, 180_000);

    afterAll(async () => {
      dev?.child.kill("SIGKILL");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    }, 60_000);

    it("the workflow's agent step runs (no 'Agent contract blocked'), the approval waits for a person, Approve finishes the run", async () => {
      const entries = (await dev.api("/studio/v1/entries")).entries.map((entry: { id: string; status: string; runnable: boolean }) =>
        [entry.id, entry.status, entry.runnable]);
      expect(entries).toEqual([["workflow", "ready", true], ["agent", "ready", true]]);
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await openEntry(page, "workflow");
      await fillRawInput(page, "hello");
      await page.locator(S.runSubmit).click();
      await waitForRunStatus(page, "waiting");
      const runId = runIdOf(page);
      const run = await dev.api(`/studio/v1/runs/${encodeURIComponent(runId)}`);
      expect(run.steps.map((step: { nodeId: string; status: string }) => [step.nodeId, step.status])).toEqual([["input", "succeeded"], ["agent", "succeeded"], ["approval", "waiting"]]);
      expect(JSON.stringify(run)).not.toContain("contract blocked");
      await page.screenshot({ path: path.join(artifactsDir(), `l0-init-waiting-${engine}.png`), caret: "initial" });
      // The approval is a card in the story, under the step that asks (no panel to open first).
      await page.waitForSelector(`[data-testid="decision"] ${S.decisionApprove}`);
      await page.locator(S.decisionApprove).click();
      await waitForRunStatus(page, "succeeded");
      await page.screenshot({ path: path.join(artifactsDir(), `l0-init-run-${engine}.png`), caret: "initial" });
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    }, 120_000);

    it("the agent entry opens in Chat and answers (it was shown, not run, before)", async () => {
      await page.goto(`${dev.link.split("#")[0]}#/e/agent`);
      await page.waitForSelector('[data-testid="chat-input"]');
      await page.locator('[data-testid="chat-input"]').fill("hello");
      await page.locator('[data-testid="chat-input"]').press("Enter");
      await page.waitForFunction(() => {
        const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
        return replies.length === 1 && replies[0]?.getAttribute("data-status") === "succeeded";
      }, undefined, { timeout: 30_000 });
      expect((await page.locator('[data-testid="chat-message"][data-role="agent"] [data-testid="chat-text"]').textContent())?.length).toBeGreaterThan(0);
      await page.screenshot({ path: path.join(artifactsDir(), `l0-init-chat-${engine}.png`), caret: "initial" });
      expect(watched.elsewhere, "non-loopback requests").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    }, 90_000);
  });
