// W12: run presets on Omega Studio's page, end to end, in Chromium, Firefox and WebKit (Playwright 1.60.0)
// against the BUILT `omega dev` and its real worker, on a copy of the Studio fixture project. The only fake is
// the model: `support` uses a function model (scripted, deterministic) that ASSERTS the system prompt it is
// sent (the source instructions or a preset's `Persona: <Name>. …`; anything else fails the reply) and
// answers as that persona, with " [t=…]" when given a temperature. Every non-loopback request is aborted and
// recorded (there must be none), and so is every CSP violation and page error.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { calmViolations, fillRawInput, STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import {
  e2eEngines, launchEngine, startDev, watchedContext, workspace, type DevServer, type EngineName, type WatchedContext
} from "./harness.js";

const P = {
  picker: '[data-testid="preset-picker"]', open: '[data-testid="presets-open"]', sheet: '[data-testid="preset-sheet"]',
  close: '[data-testid="preset-sheet-close"]', row: (name: string) => `[data-testid="preset-row"]:has(.preset-row-name:text-is("${name}"))`,
  newPreset: '[data-testid="preset-new"]', name: '[data-testid="preset-name"]', instructions: '[data-testid="preset-instructions"]',
  context: '[data-testid="preset-context"]', note: '[data-testid="preset-note"]', save: '[data-testid="preset-save"]',
  problem: '[data-testid="preset-problem"]', edit: '[data-testid="preset-edit"]', detail: '[data-testid="preset-detail"]',
  version: (n: number) => `[data-testid="preset-version"][data-version="${n}"]`, change: '[data-testid="preset-change"]',
  copy: '[data-testid="preset-copy"]', json: '[data-testid="preset-json"]', gear: '[data-testid="node-gear"]',
  gearField: (name: string) => `[data-testid="gear-field"][data-field="${name}"]`, gearSave: '[data-testid="gear-save"]',
  gearSaved: '[data-testid="gear-saved"]', input: '[data-testid="chat-input"]', view: '[data-testid="chat-view"]',
  agent: '[data-testid="chat-message"][data-role="agent"]'
} as const;
const ADA = "Persona: Ada. Answer briefly.";
const BO = "Persona: Bo. Answer warmly.";

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function waitForReplies(page: Page, count: number): Promise<void> {
  await page.waitForFunction((wanted) => {
    const replies = document.querySelectorAll('[data-testid="chat-message"][data-role="agent"]');
    const last = replies[replies.length - 1];
    return replies.length === wanted && last?.getAttribute("data-status") !== "running" &&
      document.querySelector('[data-testid="chat-view"]')?.getAttribute("data-answering") === "false";
  }, count, { timeout: 30_000 });
}

/** Sends a message and returns the reply's text, its status and the preset label under it. */
async function send(page: Page, message: string, replies: number): Promise<{ text: string; status: string; preset: string; runId: string }> {
  await page.locator(P.input).fill(message);
  await page.locator(P.input).press("Enter");
  await waitForReplies(page, replies);
  const reply = page.locator(P.agent).last();
  const bubble = reply.locator('[data-testid="chat-text"]');
  return {
    text: (await bubble.count()) === 0 ? "" : (await bubble.textContent()) ?? "", status: (await reply.getAttribute("data-status")) ?? "",
    preset: (await reply.locator('[data-testid="run-preset"]').count()) === 0 ? "" : (await reply.locator('[data-testid="run-preset"]').textContent()) ?? "",
    runId: (await reply.getAttribute("data-run-id")) ?? ""
  };
}

/** The workflow JSON each run executed, read straight from omega dev's SQLite store (read-only). */
async function storedGraphs(project: string, runIds: readonly string[]): Promise<string[]> {
  const sqlite = await import("node:sqlite");
  const db = new sqlite.DatabaseSync(path.join(project, ".omega", "studio", "studio.sqlite"), { readOnly: true });
  try {
    return runIds.map((runId) => {
      const row = db.prepare("SELECT workflow_json FROM studio_runs WHERE id = ?").get(runId) as { workflow_json?: unknown } | undefined;
      if (typeof row?.workflow_json !== "string" || !row.workflow_json.startsWith("{")) throw new Error(`run ${runId} has no stored graph`);
      return row.workflow_json;
    });
  } finally { db.close(); }
}

async function newChat(page: Page): Promise<void> {
  await page.evaluate(() => { window.location.hash = "#/e/support"; });
  await page.waitForSelector(`${P.view}[data-thread-id=""]`);
  await page.waitForSelector(P.picker);
}

async function createInSheet(page: Page, name: string, fill: { instructions?: string; context?: string }): Promise<void> {
  await page.locator('[data-testid="preset-row"]').first().click();
  await page.locator(P.newPreset).click();
  await page.locator(P.name).fill(name);
  if (fill.instructions !== undefined) await page.locator(P.instructions).fill(fill.instructions);
  if (fill.context !== undefined) {
    const raw = page.locator('[data-testid="preset-context-editor"]').getByRole("button", { name: "Raw JSON", exact: true });
    if (await raw.count() > 0) await raw.click();
    await page.locator(P.context).fill(fill.context);
  }
  await page.locator(P.save).click();
}

describe.each(e2eEngines())("W12 run presets in %s (built omega dev; support's model is scripted, deterministic, and asserts its system prompt)",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let watched: WatchedContext;
    let page: Page;
    const ids: Record<string, string> = {};
    let sourceHashes: string[] = [];
    const sources = () => [path.join(ws.project, "entries", "support.ts"), path.join(ws.project, "omega.studio.json")];
    const catalog = () => dev.api<{ presets: Array<{ id: string; name: string; activeVersion: number }> }>("/studio/v1/entries/support/presets");

    beforeAll(async () => {
      ws = await workspace(`presets-${engine}`);
      sourceHashes = sources().map(sha);
      dev = await startDev(ws.project, ws.env);
      browser = await launchEngine(engine, ws.env);
      watched = await watchedContext(browser);
      page = await watched.context.newPage();
    }, 120_000);

    // Only this engine's omega dev is stopped here: under load a slow close must not reach the next engine's server.
    afterAll(async () => {
      dev?.child.kill("SIGKILL");
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    }, 60_000);

    it("fake-detector: two presets made in the sheet; the scripted model asserts each one's instructions, replies differently; one graph", async () => {
      await page.goto(dev.link);
      await page.waitForSelector(S.entriesHome);
      await page.locator(S.entryRow("support")).click();
      await page.waitForSelector(P.picker);
      expect(await page.locator(P.picker).inputValue()).toBe("");
      await page.locator(P.open).click();
      await page.waitForSelector(P.sheet);
      expect(await page.locator('[data-testid="preset-as-written"]').textContent()).toContain("Answer the customer. Look up orders with lookup_order.");
      await createInSheet(page, "Ada", { instructions: ADA });
      await page.waitForSelector(`${P.detail} .section-title:text-is("Ada")`);
      await createInSheet(page, "Bo", { instructions: BO });
      await page.waitForSelector(`${P.detail} .section-title:text-is("Bo")`);
      for (const preset of (await catalog()).presets) ids[preset.name] = preset.id;
      await page.locator(P.close).click();
      expect(await calmViolations(page)).toEqual([]);
      await page.locator(P.picker).selectOption(ids.Ada!);
      const ada = await send(page, "hi", 1);
      expect(ada).toMatchObject({ status: "succeeded", text: "Ada: Reply 1 to: hi", preset: "Ran with Ada (v1)" });
      // Preset B on the same thread is given A's turn (the thread's state) and says whom it follows.
      await page.locator(P.picker).selectOption(ids.Bo!);
      const bo = await send(page, "and now?", 2);
      expect(bo).toMatchObject({ status: "succeeded", text: "Bo: Reply 2 to: and now? (after Ada)", preset: "Ran with Bo (v1)" });
      // The run records carry the preset id and version.
      expect((await dev.api(`/studio/v1/runs/${ada.runId}`)).preset).toEqual({ id: ids.Ada, name: "Ada", version: 1 });
      expect((await dev.api(`/studio/v1/runs/${bo.runId}`)).preset).toEqual({ id: ids.Bo, name: "Bo", version: 1 });
      // One graph: both runs' drift says they ran on the graph declared now, the same one.
      const drifts = await Promise.all([ada.runId, bo.runId].map((runId) => dev.api(`/studio/v1/runs/${runId}/drift`)));
      expect(drifts.map((drift) => [drift.graph, drift.ranOn])).toEqual([["current", drifts[0].current], ["current", drifts[0].current]]);
      // And the graph each run executed, as Studio's own run table stored it, is byte-identical.
      expect(new Set(await storedGraphs(ws.project, [ada.runId, bo.runId])).size).toBe(1);
      // The model really checks: instructions that are not a persona fail the reply with its assertion.
      await page.locator(P.open).click();
      await createInSheet(page, "Odd", { instructions: "Be someone else." });
      await page.waitForSelector(`${P.detail} .section-title:text-is("Odd")`);
      await page.locator(P.close).click();
      const odd = await send(page, "who?", 3);
      expect(odd.status).toBe("failed");
      expect(await page.locator(P.agent).last().locator('[data-testid="chat-error"]').textContent()).toContain("unexpected system prompt");
      expect(sources().map(sha)).toEqual(sourceHashes);
    }, 120_000);

    it("an edit makes v2 with its diff; activating v1 reproduces v1's reply", async () => {
      await newChat(page);
      await page.locator(P.picker).selectOption(ids.Ada!);
      const v1 = await send(page, "hello", 1);
      expect(v1.text).toBe("Ada: Reply 1 to: hello");
      await page.locator(P.open).click();
      await page.locator(P.row("Ada")).click();
      await page.locator(P.edit).click();
      await page.locator(P.instructions).fill("Persona: Cy. Answer briefly.");
      await page.locator(P.note).fill("Cy speaks");
      await page.locator(P.save).click();
      await page.waitForSelector(`${P.version(2)} [data-testid="preset-active"]`);
      await page.locator(`${P.version(2)} [data-testid="preset-changes"]`).click();
      await page.waitForSelector(P.change);
      expect(await page.locator(P.change).evaluateAll((rows) => rows.map((row) => [row.getAttribute("data-path"), row.getAttribute("data-kind")])))
        .toEqual([["$.instructions", "changed"]]);
      await page.locator(P.close).click();
      await newChat(page);
      expect((await send(page, "hello", 1)).text).toBe("Cy: Reply 1 to: hello");
      await page.locator(P.open).click();
      await page.locator(P.row("Ada")).click();
      await page.locator(`${P.version(1)} [data-testid="preset-activate"]`).click();
      await page.waitForSelector(`${P.version(1)} [data-testid="preset-active"]`);
      await page.locator(P.close).click();
      await newChat(page);
      const again = await send(page, "hello", 1);
      expect(again).toMatchObject({ text: v1.text, preset: "Ran with Ada (v1)" });
    }, 120_000);

    it("an invalid context gets 422 with the path, in the sheet and from the API", async () => {
      await page.locator(P.open).click();
      await createInSheet(page, "Gold", { context: '{"tier": "gold"}' });
      await page.waitForSelector(P.problem);
      expect(await page.locator(P.problem).textContent()).toContain("$.config.context.tier");
      const response = await fetch(`${dev.url}/studio/v1/entries/support/presets`, {
        method: "POST", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Gold", config: { context: { tier: "gold" } } })
      });
      expect(response.status).toBe(422);
      expect((await response.json()).error).toMatchObject({ code: "invalid_context", details: { path: "$.config.context.tier" } });
      await page.locator(P.close).click();
    }, 60_000);

    it("a gear edit changes only the declared field; the run bar's choice runs the graph with it; Copy as JSON hands it over", async () => {
      await newChat(page);
      await page.locator(P.picker).selectOption("");
      await page.locator(P.input).evaluate((element) => (element as HTMLElement).blur());
      await page.keyboard.press("g");
      await page.waitForSelector(S.node("support"));
      await page.locator(S.node("support")).click();
      // The step's settings are in its ⋯ (calm rule 14: the step view stays within budget in every state; S1-r9 #1).
      await page.waitForSelector(S.stepView);
      expect(await page.locator(P.gear).count(), "no form at rest").toBe(0);
      await page.locator(S.stepMenu).click();
      await page.locator('[data-testid="step-view-settings"]').click();
      await page.waitForSelector(P.gear);
      await page.locator(P.gearField("temperature")).fill("0.5");
      await page.locator(P.gearSave).click();
      await expect.poll(() => page.locator(P.gearSaved).textContent()).toBe("Saved as support settings v1");
      await page.locator(P.gearField("temperature")).fill("0.2");
      await page.locator(P.gearSave).click();
      await expect.poll(() => page.locator(P.gearSaved).textContent()).toBe("Saved as support settings v2");
      ids.settings = (await catalog()).presets.find((preset) => preset.name === "support settings")!.id;
      expect((await dev.api(`/studio/v1/presets/${ids.settings}/diff?from=1&to=2`)).changes)
        .toEqual([{ path: "$.nodes.support.temperature", kind: "changed", before: 0.5, after: 0.2 }]);
      // The gear made it the chosen setting: the composer under the step view says the next turn runs with it (rule 11).
      await expect.poll(() => page.locator('[data-testid="run-note"]').textContent()).toContain("Next run uses support settings");
      await page.locator(S.stepViewBack).click();
      await page.waitForSelector(`${S.inputEditor}, ${S.runAction}`);
      if (await page.locator(S.inputEditor).count() === 0) await page.locator(S.runAction).click();
      await fillRawInput(page, "hi");
      await page.locator(S.runSubmit).click();
      await page.waitForFunction(() => document.querySelector('[data-testid="run-status"]')?.getAttribute("data-status") === "succeeded", undefined,
        { timeout: 30_000 });
      await expect.poll(() => page.locator('[data-testid="run-preset"]').last().textContent()).toBe("Ran with support settings (v2)");
      const runId = new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run")!;
      const run = await dev.api(`/studio/v1/runs/${runId}`);
      expect([run.output, run.preset]).toEqual(["Reply 1 to: hi [t=0.2]", { id: ids.settings, name: "support settings", version: 2 }]);
      expect(await calmViolations(page)).toEqual([]);
      // Copy as JSON: the version as a developer would move it into source; Studio wrote no file. The settings sheet opens
      // from the answer's ⋯ in the graph view (its map head holds no controls, calm rule 14).
      await page.locator('[data-testid="turn-menu"]').last().click();
      await page.locator('[data-testid="turn-action-settings"]').click();
      await page.locator(P.row("support settings")).click();
      await page.locator(P.copy).click();
      expect(JSON.parse(await page.locator(P.json).inputValue())).toEqual({
        config: { nodes: { support: { temperature: 0.2 } } }, entry: "support", id: ids.settings, preset: "support settings", version: 2
      });
      await page.locator(P.close).click();
      expect(sources().map(sha)).toEqual(sourceHashes);
    }, 120_000);

    it("opens the exact source assistant for Support rather than a saved assistant", async () => {
      const page = await watched.context.newPage();
      try {
        await page.goto(dev.link);
        await page.locator(S.entriesHome).waitFor();
        await page.locator(S.entryRow("support")).click();
        await page.locator(P.open).click();
        const savedRow = page.locator(P.row("Bo"));
        await savedRow.click();
        const saved = page.locator(P.detail);
        expect(await saved.getByRole("heading").allTextContents()).toEqual(["Bo"]);
        expect(await saved.getAttribute("data-preset-id")).toBe(ids.Bo);

        const title = "Support's own agent · default";
        const row = page.locator(P.row(title));
        await row.click();
        const detail = page.getByTestId("preset-as-written");
        expect(await detail.getByRole("heading").allTextContents()).toEqual([title]);
        expect(await row.getAttribute("aria-pressed")).toBe("true");
        expect(await row.getAttribute("data-preset-id")).toBe("");
        expect(await detail.locator(".preset-text").allTextContents()).toEqual(["Answer the customer. Look up orders with lookup_order."]);
        await page.locator(P.close).click();
      } finally {
        await page.close();
      }
    }, 60_000);

    it("presets survive an omega dev restart; nothing left the machine", async () => {
      const before = await catalog();
      dev.child.kill("SIGKILL");
      await dev.exited;
      dev = await startDev(ws.project, ws.env);
      expect((await catalog()).presets).toEqual(before.presets);
      expect(watched.elsewhere).toEqual([]);
      expect(watched.violations).toEqual([]);
      expect(watched.errors).toEqual([]);
    }, 90_000);
  });
