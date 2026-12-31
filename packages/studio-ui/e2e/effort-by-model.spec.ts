// Reasoning effort is offered by the model that will run, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per
// run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts). A made-up key; no model is called.
//
//   an agent on Claude Opus 4.6 offers it in Chat; with an assistant that runs it on Claude Haiku 4.5, which takes none,
//   nothing is offered (Graph's Run settings ask the same function: running-models.test.ts)

import { readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const ENTRY = `import { agent, createOmega, createProviderFromModel, InMemoryTraceSink } from "@omega/core";
const models = ["anthropic:claude-opus-4-6", "anthropic:claude-haiku-4-5"];
export const thinker = agent({ id: "thinker", name: "Thinker", model: models[0]!, instructions: "Answer in one word.", memory: false });
export const app = createOmega({ providers: models.map((model) => createProviderFromModel(model)), agents: [thinker], trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())(
  "reasoning effort by the model that runs, in %s",
  (engine: EngineName) => {
    let ws: Awaited<ReturnType<typeof workspace>>;
    let dev: DevServer;
    let browser: Browser;
    let assistant: string;

    beforeAll(async () => {
      ws = await workspace(`effort-${engine}`);
      writeFileSync(path.join(ws.project, "entries", "thinker.ts"), ENTRY);
      const file = path.join(ws.project, "omega.studio.json");
      const manifest = JSON.parse(readFileSync(file, "utf8")) as { entries: object[] };
      manifest.entries.push({
        id: "thinker",
        kind: "agent",
        module: "./entries/thinker.ts",
        export: "thinker",
      });
      writeFileSync(file, JSON.stringify(manifest));
      dev = await startDev(ws.project, { ...ws.env, ANTHROPIC_API_KEY: "made-up" });
      const made = await dev.api<{ id?: string; preset?: { id: string } }>(
        "/studio/v1/entries/thinker/presets",
        { name: "Small one", config: { model: "anthropic:claude-haiku-4-5" } },
      );
      assistant = (made.preset?.id ?? made.id)!;
      browser = await launchEngine(engine, ws.env);
    }, 120_000);

    afterAll(async () => {
      killAllDevServers();
      await browser?.close();
      if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
    });

    it.each([
      ["the agent as it is written", undefined, 1],
      ["an assistant on a model that takes none", "Small one", 0],
    ] as const)(
      "%s",
      async (_name, chosen, offered) => {
        const watched = await watchedContext(browser, { viewport: { width: 1280, height: 800 } });
        const page = await watched.context.newPage();
        page.setDefaultTimeout(15_000);
        if (chosen !== undefined)
          await page.addInitScript(
            (id) => localStorage.setItem("omega-studio-preset:thinker", id),
            assistant,
          );
        await page.goto(dev.link);
        await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
        await page.evaluate(() => {
          window.location.hash = "#/e/thinker";
        });
        await page.waitForSelector('[data-testid="chat-view"]');
        await page
          .getByText(chosen ?? "Thinker's own agent")
          .first()
          .waitFor({ state: "attached" });
        await expect
          .poll(() => page.getByTestId("chat-reasoning-effort").count(), { timeout: 10_000 })
          .toBe(offered);
        if (offered === 1)
          expect(
            await page.getByTestId("chat-reasoning-effort").locator("option").allTextContents(),
          ).toEqual(["Not set (agent or provider decides)", "Low", "Medium", "High"]);
        expect(watched.elsewhere, "non-loopback requests").toEqual([]);
        expect(watched.violations, "CSP violations").toEqual([]);
        expect(watched.errors, "page errors").toEqual([]);
        await watched.context.close();
      },
      60_000,
    );
  },
);
