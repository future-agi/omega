// Change on the samples as shipped (STUDIO-10X §6.11; verdict S1-r8: the Settings sheet of a multi-agent sample pointed
// at a gear that did not exist), end to end, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run)
// against the BUILT `omega dev` on a copy of packages/studio/samples/support-desk with no credentials. No model call:
// what is proven here is that Change reaches every agent of Support (two) and Research team (three) from the sheet
// itself, and that what is saved is exactly what was typed, per agent. (That a saved setting reaches the model is the
// server's presets-agents test with function models, and the live proof with Gemini 3.5 Flash.)
//
//   - a new conversation's "Change settings…" link opens the sheet; "As written" lists every agent by its map name with
//     its own model and instructions
//   - New setting shows one group per agent with its own model, instructions and (where the agent has tools) tools
//   - saved, the server keeps exactly those values under each agent's step (config.nodes), and nothing else; the
//     composer says the setting the next turn runs with; no source file changed
//   - the sheet's words: no gear, and none of the words §4 keeps off the page (entry, preset, experiment, dataset, node)

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser, Page } from "playwright";
import { e2eEngines, killAllDevServers, launchEngine, startDev, watchedContext, type DevServer, type EngineName, type WatchedContext } from "./harness.js";
import { samplesWorkspace, type L5Workspace } from "./l5-support.js";
import { evidenceDir } from "./u2-support.js";

const SAMPLES = [
  { entry: "support", agents: ["Draft reply", "Write the reply"], name: "Careful replies" },
  { entry: "research-team", agents: ["Numbers researcher", "Policy researcher", "Writer"], name: "Short answers" }
] as const;
const OFF_THE_PAGE = /\b(gear|presets?|entry|entries|experiments?|datasets?|nodes?|thread|checkpoint)\b/i;

describe.each(e2eEngines())("Change on the shipped samples in %s (built omega dev; no credentials, no model call)", (engine: EngineName) => {
  let browser: Browser;
  let ws: L5Workspace;
  let dev: DevServer;
  const contexts: WatchedContext[] = [];
  const sources = () => readdirSync(path.join(ws.project, "entries")).sort()
    .map((file) => `${file}:${createHash("sha256").update(readFileSync(path.join(ws.project, "entries", file))).digest("hex")}`);
  let before: string[] = [];

  beforeAll(async () => {
    ws = await samplesWorkspace(`samples-change-${engine}`);
    before = sources();
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    for (const watched of contexts) await watched.context.close().catch(() => undefined);
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(entry: string): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, { viewport: { width: 1440, height: 900 } });
    contexts.push(watched);
    const page = await watched.context.newPage();
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((target) => { window.location.hash = target; }, `#/e/${entry}`);
    await page.waitForSelector('[data-testid="story"]');
    return { watched, page };
  }

  for (const sample of SAMPLES) {
    it(`${sample.entry}: the sheet sets each of its ${sample.agents.length} agents inline; the server keeps exactly what was typed, per agent`, async () => {
      const { watched, page } = await open(sample.entry);
      const catalog0 = await dev.api(`/studio/v1/entries/${sample.entry}/presets`);
      const agents = catalog0.options.agents as Array<{ nodeId: string; agentId: string; model: string; instructions: string; tools: string[] | null }>;
      expect(agents).toHaveLength(sample.agents.length);

      // A new conversation has no answer (no ⋯) yet: its Change settings link opens the sheet.
      await page.locator('[data-testid="story-action-settings"]').click();
      const sheet = page.locator('[data-testid="preset-sheet"]');
      await sheet.waitFor();
      // As written: every agent by its map name, each with its own model and instructions.
      const written = sheet.locator('[data-testid="preset-agent-written"]');
      await expect.poll(() => written.count()).toBe(sample.agents.length);
      expect(await written.locator(".preset-agent-name").allTextContents()).toEqual([...sample.agents]);
      for (const [index, agent] of agents.entries()) {
        const text = await written.nth(index).innerText();
        expect(text).toContain(agent.model);
      }
      expect(await sheet.innerText(), "words the page never says").not.toMatch(OFF_THE_PAGE);
      await page.screenshot({ path: path.join(evidenceDir(), `samples-change-${engine}-${sample.entry}-as-written.png`) });

      // New setting: one group per agent, each with its own model and instructions (and tools where it has them).
      await sheet.locator('[data-testid="preset-new"]').click();
      const groups = sheet.locator('[data-testid="preset-agent"]');
      await expect.poll(() => groups.count()).toBe(sample.agents.length);
      expect(await groups.locator("legend.preset-agent-name").allTextContents()).toEqual([...sample.agents]);
      for (const [index, agent] of agents.entries()) {
        const group = groups.nth(index);
        expect(await group.getAttribute("data-node-id")).toBe(agent.nodeId);
        expect(await group.locator('[data-testid="preset-model"]').getAttribute("placeholder")).toBe(agent.model);
        expect(await group.locator('[data-testid="preset-instructions"]').count()).toBe(1);
        expect(await group.locator('[data-testid="preset-tools"]').count()).toBe((agent.tools ?? []).length > 0 ? 1 : 0);
      }
      expect(await sheet.innerText(), "words the page never says (editor)").not.toMatch(OFF_THE_PAGE);

      // Set the first and the last agent's instructions; leave the others as written.
      const typed: Record<string, { instructions: string }> = {};
      for (const index of [0, agents.length - 1]) {
        const words = `Answer in at most three sentences (${sample.agents[index]}).`;
        await groups.nth(index).locator('[data-testid="preset-instructions"]').fill(words);
        typed[agents[index]!.nodeId] = { instructions: words };
      }
      await sheet.locator('[data-testid="preset-name"]').fill(sample.name);
      await page.screenshot({ path: path.join(evidenceDir(), `samples-change-${engine}-${sample.entry}-editor.png`) });
      await sheet.locator('[data-testid="preset-save"]').click();
      await page.waitForSelector(`[data-testid="preset-detail"] .section-title:text-is("${sample.name}")`);

      // The server keeps exactly that, under each agent's step, and nothing else.
      const catalog = await dev.api(`/studio/v1/entries/${sample.entry}/presets`);
      const saved = catalog.presets.find((preset: { name: string }) => preset.name === sample.name);
      expect(saved).toMatchObject({ activeVersion: 1 });
      const config = saved.versions.find((version: { version: number }) => version.version === saved.activeVersion).config;
      expect(config).toEqual({ nodes: typed });

      // Chosen in the sheet, it is the setting the next turn runs with, and the composer says so (calm rule 11).
      await sheet.locator('[data-testid="preset-sheet-close"]').click();
      await expect.poll(() => page.locator('[data-testid="run-note"]').textContent()).toContain(`Next run uses ${sample.name}`);
      expect(sources(), "no source file changed").toEqual(before);
      expect(watched.elsewhere, "requests to other hosts").toEqual([]);
      expect(watched.errors, "page errors").toEqual([]);
    }, 120_000);
  }
});
