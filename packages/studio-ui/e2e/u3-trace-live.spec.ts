// Lane S2-TRACE LIVE (STUDIO-10X §6.13, §6.14, P22; the owner: "I can't see traces"): the Support and Research team
// samples on a real model, through the page, against the BUILT `omega dev`, in one engine. It runs only with
// STUDIO_E2E_LIVE=1 and a samples folder (STUDIO_U2_SAMPLES, else the build's own); the model is whatever the samples'
// house model is (vertex:gemini-3.5-flash as shipped; a verification copy may name another, and STUDIO_S2_LIVE_MODEL
// says which, for the record). Only the credential variables named in STUDIO_S2_LIVE_KEYS pass to omega dev (values
// never printed). Nothing here is a scripted model: results are labelled live.
//
//   Support         one turn (approve the tool call it asks for), then Timing: the trace tree's steps, the model calls
//                   inside Draft reply and Write the reply with reported tokens and a cost (a price for the live model
//                   is set first, from the built-in price of the same Gemini model); then Try this call on Draft reply's
//                   call with changed instructions: one real call, no run made, no tool run, priced, beside the original.
//   Research team   one turn; the two researchers' steps start within 50 ms of each other in the tree and on the bars
//                   (P22), each researcher's model and tool calls are nested under it, agent time is the wall-clock less
//                   nothing (no person waited); then Rerun from this step on the writer with a changed model setting.
//   On a setting    a Research team turn with a setting (the writer at temperature 0.4 on the live model): Try opens on
//                   0.4, a try with changed instructions changes only the prompt, and Rerun from this step runs the writer
//                   with the setting it writes, which is the turn's setting plus the instructions (S2-TRACE verdict 2).
//                   The live copy's house model is the live model too, so a dropped setting would not show in the model
//                   id here; call-try/routes.test.ts proves that with two scripted models.

import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
import { e2eEngines, killAllDevServers, launchEngine, REPO, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { samplesFolder, samplesWorkspace, screenshotAsIs } from "./u2-support.js";

const LIVE = process.env.STUDIO_E2E_LIVE === "1" && samplesFolder() !== undefined;
const MODEL = process.env.STUDIO_S2_LIVE_MODEL ?? "vertex:gemini-3.5-flash";
const KEYS = (process.env.STUDIO_S2_LIVE_KEYS ?? "").split(",").map((name) => name.trim()).filter(Boolean);
const TURN_MS = 240_000;
const runIdOf = (page: Page) => new URLSearchParams(new URL(page.url()).hash.split("?")[1] ?? "").get("run") ?? "";
const evidence = () => process.env.STUDIO_S2_TRACE_EVIDENCE ?? path.join(REPO, ".omega", "program", "S2-TRACE", "live");

interface TreeNode { kind: string; id: string; nodeId: string; parentId: string | null; offsetMs: number | null; durationMs: number | null;
  tokens?: { total: number; reportedCalls: number }; cost?: { usd: number | null; pricedCalls: number }; call?: { model: string; callId: string } }
interface Tree { wallMs: number; agentMs: number; humanWaitMs: number; modelCalls: number; toolCalls: number; tokens: { total: number; reportedCalls: number };
  cost: { usd: number | null; pricedCalls: number }; nodes: TreeNode[] }

describe.skipIf(!LIVE).each(e2eEngines().slice(0, 1))(`S2-TRACE live on ${MODEL} in %s`, (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof samplesWorkspace>>;
  let dev: DevServer;
  let browser: Browser;
  const record: Record<string, unknown> = { evidence: "live", model: MODEL, engine };

  beforeAll(async () => {
    ws = await samplesWorkspace(`s2-trace-live-${engine}`, undefined);
    const keys = Object.fromEntries(KEYS.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
    dev = await startDev(ws.project, { ...ws.env, ...keys });
    browser = await launchEngine(engine, ws.env);
    // A price for the live model, when it has none built in: the built-in price of the same Gemini model (a row "you" set).
    const prices = await dev.api<{ prices: Array<{ model: string; inputPerMillionUsd: number; outputPerMillionUsd: number }> }>("/studio/v1/prices");
    const own = prices.prices.find((row) => row.model === MODEL);
    const same = prices.prices.find((row) => row.model === "vertex:gemini-3.5-flash");
    if (own === undefined && same !== undefined) {
      const set = await fetch(`${dev.url}/studio/v1/prices/${encodeURIComponent(MODEL)}`, {
        method: "PUT", headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" },
        body: JSON.stringify({ inputPerMillionUsd: same.inputPerMillionUsd, outputPerMillionUsd: same.outputPerMillionUsd })
      });
      expect(set.status, "the price is set").toBe(200);
      record.priceSet = { model: MODEL, from: "vertex:gemini-3.5-flash", input: same.inputPerMillionUsd, output: same.outputPerMillionUsd };
    }
  }, 180_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    writeFileSync(path.join(evidence(), `live-${engine}.json`), `${JSON.stringify(record, null, 2)}\n`);
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function openPage(entry: string): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, `#/e/${entry}`);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  const shot = (page: Page, watched: WatchedContext, name: string) => screenshotAsIs(page, engine, path.join(evidence(), `${engine}-${name}.png`), watched);
  const tree = (runId: string) => dev.api<Tree>(`/studio/v1/runs/${encodeURIComponent(runId)}/trace-tree`);

  it("Support: the turn's trace tree shows each step and the real model calls inside it, with tokens and cost; Try this call sends one " +
    "real call with changed instructions, makes no run and runs no tool", async () => {
    const { watched, page } = await openPage("support");
    await page.locator('[data-testid="composer-message"]').fill("My order A-1001 never arrived");
    await page.locator('[data-testid="composer-message"]').press("Enter");
    const card = page.locator('[data-testid="decision"]');
    await card.waitFor({ timeout: TURN_MS });
    record.supportTool = (await card.locator('[data-testid="tool-name"]').innerText()).trim();
    // A destructive tool card: `a` does nothing there (item 438), so Approve is focused and takes Enter.
    await card.locator('[data-testid="decision-approve"]').focus();
    await page.keyboard.press("Enter");
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: TURN_MS });
    const runId = runIdOf(page);
    const support = await tree(runId);
    const steps = support.nodes.filter((node) => node.kind === "step").map((node) => node.nodeId);
    expect(steps).toEqual(expect.arrayContaining(["lookup", "draft", "reply", "final"]));
    const models = support.nodes.filter((node) => node.kind === "model");
    expect(models.length).toBeGreaterThanOrEqual(2);
    expect(models.every((node) => node.call?.model === MODEL)).toBe(true);
    expect(support.tokens.reportedCalls, "the provider reported tokens").toBeGreaterThan(0);
    record.support = { runId, wallMs: support.wallMs, agentMs: support.agentMs, humanWaitMs: support.humanWaitMs, modelCalls: support.modelCalls,
      toolCalls: support.toolCalls, tokens: support.tokens, cost: support.cost, steps };
    // The page: [Map | Timing], the rows, the header line, a model call opened in place.
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.waitForSelector(`[data-testid="timing-view"] ${S.traceSpan}`);
    record.supportSummary = await page.locator('[data-testid="trace-count"]').innerText();
    expect(record.supportSummary).toMatch(/wall-clock · agent .* waiting for you .* model calls/);
    const draftCall = page.locator(`${S.traceSpan}[data-kind="model"]`).first();
    await draftCall.click();
    record.supportCallTokens = await page.locator('[data-testid="trace-tokens"] dd').innerText();
    record.supportCallCost = await page.locator('[data-testid="trace-cost"] dd').innerText();
    expect(record.supportCallTokens).toMatch(/\d+ in · \d+ out/);
    await shot(page, watched, "support-timing");
    // Try this call on Draft reply's call: changed instructions, one real call.
    await page.locator('[data-testid="trace-try-call"]').click();
    await page.waitForSelector('[data-testid="try-call"][data-node-id="draft"]');
    const thread = (await dev.api<{ threadId: string }>(`/studio/v1/runs/${encodeURIComponent(runId)}`)).threadId;
    const runsBefore = (await dev.api<{ runs: unknown[] }>(`/studio/v1/threads/${encodeURIComponent(thread)}`)).runs.length;
    const system = page.locator('[data-testid="try-call-system"]');
    await system.fill(`${await system.inputValue()}\nIf the parcel is lost, prefer the "refund" route over "note".`);
    await page.locator('[data-testid="try-call-run"]').click();
    const result = page.locator('[data-testid="try-call-result"]').first();
    await result.waitFor({ timeout: TURN_MS });
    record.tryAnswer = await result.innerText();
    record.originalAnswer = await page.locator('[data-testid="try-call-original"]').innerText();
    expect(record.tryAnswer).toMatch(/route/);
    expect((await dev.api<{ runs: unknown[] }>(`/studio/v1/threads/${encodeURIComponent(thread)}`)).runs.length, "no run was made").toBe(runsBefore);
    expect(await page.locator('[data-testid="try-call-not-applied"]').innerText()).toBe("Not applied to Support: what it runs with has not changed.");
    await shot(page, watched, "support-try");
    await watched.context.close();
  }, 600_000);

  it("Research team: the two researchers start within 50 ms of each other (P22), their calls nest under them, agent time is the " +
    "wall-clock with no person waiting; Rerun from this step on the writer runs it again with a changed setting and reuses the researchers", async () => {
    const { watched, page } = await openPage("research-team");
    await page.locator('[data-testid="composer-message"]').fill("Should Acme offer free returns?");
    await page.locator('[data-testid="composer-message"]').press("Enter");
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: TURN_MS });
    const runId = runIdOf(page);
    const research = await tree(runId);
    const numbers = research.nodes.find((node) => node.kind === "step" && node.nodeId === "numbers")!;
    const policies = research.nodes.find((node) => node.kind === "step" && node.nodeId === "policies")!;
    expect(Math.abs((numbers.offsetMs ?? 0) - (policies.offsetMs ?? 1e9)), "side by side within 50 ms (P22)").toBeLessThanOrEqual(50);
    for (const step of [numbers, policies]) {
      const inside = research.nodes.filter((node) => node.parentId === step.id).map((node) => node.kind);
      expect(inside).toEqual(expect.arrayContaining(["model", "tool"]));
    }
    expect(research.humanWaitMs).toBe(0);
    record.research = { runId, wallMs: research.wallMs, agentMs: research.agentMs, idleOrGap: research.wallMs - research.agentMs, modelCalls: research.modelCalls,
      toolCalls: research.toolCalls, tokens: research.tokens, cost: research.cost, offsets: { numbers: numbers.offsetMs, policies: policies.offsetMs } };
    await page.locator('[data-testid="map-timing-toggle"]').click();
    await page.waitForSelector(`[data-testid="timing-view"] ${S.traceSpan}`);
    const bars = await page.locator(`${S.traceSpan}[data-kind="step"]`).evaluateAll((items) => Object.fromEntries(items.map((item) =>
      [(item as HTMLElement).dataset.name, parseFloat((item.querySelector(".trace-bar") as HTMLElement).style.left)])));
    record.researchBars = bars;
    expect(Math.abs(bars.numbers! - bars.policies!), "the two bars start at the same x").toBeLessThan(2);
    await shot(page, watched, "research-timing");
    // Rerun from this step on the writer: Try the writer's call with another temperature, then rerun with it.
    const writerCall = page.locator(`${S.traceSpan}[data-kind="model"]`).last();
    await writerCall.click();
    await page.locator('[data-testid="trace-try-call"]').click();
    await page.waitForSelector('[data-testid="try-call"][data-node-id="writer"]');
    await page.locator('[data-testid="try-call-temperature"]').fill("0.2");
    await page.locator('[data-testid="try-call-run"]').click();
    await page.locator('[data-testid="try-call-result"]').first().waitFor({ timeout: TURN_MS });
    await page.waitForSelector('[data-testid="try-call-plan"]', { timeout: 30_000 });
    record.rerunPlan = await page.locator('[data-testid="try-call-plan"]').innerText();
    expect(record.rerunPlan).toMatch(/^Runs again with new settings: Writer$/m);
    await shot(page, watched, "research-try");
    await page.locator('[data-testid="try-call-rerun"]').click();
    await page.waitForFunction((before) => new URLSearchParams(location.hash.split("?")[1] ?? "").get("run") !== before, runId, { timeout: 30_000 });
    await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: TURN_MS });
    const rerunId = runIdOf(page);
    const rerun = await dev.api<{ lineage?: { relation: string; inheritedNodeIds: string[] }; preset?: { name: string } }>(`/studio/v1/runs/${encodeURIComponent(rerunId)}`);
    expect(rerun.lineage?.relation).toBe("replay");
    expect(rerun.lineage?.inheritedNodeIds).toEqual(expect.arrayContaining(["numbers", "policies"]));
    expect(rerun.preset?.name).toBe("Writer as tried");
    const rerunTree = await tree(rerunId);
    expect(rerunTree.nodes.filter((node) => node.kind === "step").map((node) => node.nodeId), "only the writer and what follows ran again").not.toContain("numbers");
    record.rerun = { runId: rerunId, steps: rerunTree.nodes.filter((node) => node.kind === "step").map((node) => node.nodeId), modelCalls: rerunTree.modelCalls, cost: rerunTree.cost };
    await shot(page, watched, "research-rerun");
    await watched.context.close();
  }, 900_000);

  it("on a setting: Try opens on the turn's temperature, changes only the prompt, and Rerun from this step keeps the turn's setting " +
    "with the tried instructions (S2-TRACE verdict 2)", async () => {
    const setting = await dev.api<{ id: string }>("/studio/v1/entries/research-team/presets", {
      name: "Live writer", config: { nodes: { writer: { model: MODEL, temperature: 0.4 } } }
    });
    await dev.api("/studio/v1/entries/research-team/presets/default", { presetId: setting.id });
    try {
      const { watched, page } = await openPage("research-team");
      await page.locator('[data-testid="composer-message"]').fill("Should Acme offer free returns?");
      await page.locator('[data-testid="composer-message"]').press("Enter");
      await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: TURN_MS });
      const runId = runIdOf(page);
      expect((await dev.api<{ preset?: { name: string } }>(`/studio/v1/runs/${encodeURIComponent(runId)}`)).preset?.name).toBe("Live writer");
      await page.locator('[data-testid="map-timing-toggle"]').click();
      await page.locator(`${S.traceSpan}[data-kind="model"]`).last().click();
      await page.locator('[data-testid="trace-try-call"]').click();
      await page.waitForSelector('[data-testid="try-call"][data-node-id="writer"]');
      expect(await page.locator('[data-testid="try-call-temperature"]').inputValue(), "the temperature the turn ran with").toBe("0.4");
      const line = "Answer in two sentences.";
      const system = page.locator('[data-testid="try-call-system"]');
      await system.fill(`${await system.inputValue()}\n${line}`);
      await page.locator('[data-testid="try-call-run"]').click();
      const result = page.locator('[data-testid="try-call-result"]').first();
      await result.waitFor({ timeout: TURN_MS });
      record.settingTry = { column: await result.locator(".try-call-column-title").innerText(), note: await page.locator('[data-testid="try-call-setting-note"]').innerText() };
      expect(await result.locator(".try-call-column-title").innerText(), "only the prompt changed").toBe("Try 1 · prompt");
      expect(await page.locator('[data-testid="try-call-setting-note"]').innerText()).toContain('on top of the setting this turn ran with, "Live writer" v1');
      await page.waitForSelector('[data-testid="try-call-plan"]', { timeout: 30_000 });
      await page.locator('[data-testid="try-call-rerun"]').click();
      await page.waitForFunction((before) => new URLSearchParams(location.hash.split("?")[1] ?? "").get("run") !== before, runId, { timeout: 30_000 });
      await page.waitForSelector('[data-testid="run-status"][data-status="succeeded"]', { timeout: TURN_MS });
      const rerunId = runIdOf(page);
      const rerun = await dev.api<{ preset?: { id: string; name: string; version: number } }>(`/studio/v1/runs/${encodeURIComponent(rerunId)}`);
      expect(rerun.preset?.name).toBe("Writer as tried");
      const kept = await dev.api<{ versions: Array<{ version: number; config: { nodes?: Record<string, Record<string, unknown>> } }> }>(
        `/studio/v1/presets/${encodeURIComponent(rerun.preset!.id)}`);
      const written = kept.versions.find((item) => item.version === rerun.preset!.version)!.config.nodes!.writer!;
      expect(written, "the turn's setting, with the tried instructions").toMatchObject({ model: MODEL, temperature: 0.4 });
      expect(String(written.instructions)).toContain(line);
      const rerunTree = await tree(rerunId);
      const writer = rerunTree.nodes.find((node) => node.kind === "model" && node.nodeId === "writer")!;
      expect(writer.call?.model).toBe(MODEL);
      const prompt = (await dev.api<{ nodes: Array<{ kind: string; nodeId: string; call?: { content?: { prompt: Array<{ role: string; content: string }> } } }> }>(
        `/studio/v1/runs/${encodeURIComponent(rerunId)}/trace-tree`)).nodes.find((node) => node.kind === "model" && node.nodeId === "writer")!.call!.content!.prompt;
      expect(prompt.find((message) => message.role === "system")?.content, "the rerun's writer was told the tried instructions").toContain(line);
      record.settingRerun = { runId: rerunId, preset: rerun.preset, written, modelCalls: rerunTree.modelCalls, cost: rerunTree.cost };
      await shot(page, watched, "research-setting-rerun");
      await watched.context.close();
    } finally {
      await dev.api("/studio/v1/entries/research-team/presets/default", { presetId: null });
    }
  }, 900_000);
});
