// Help over Home and over the messages of a LangGraph run, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per
// run) against the built `omega dev`: no key acts behind it, and it lists the keys of the page it is over. The agent is a
// small process that speaks omega-bridge/1 and answers with messages; no model.

import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type DevServer,
  e2eEngines,
  type EngineName,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const BRIDGE = `
import { createServer } from "node:http";
const entries = [{ id: "talk", label: "Talk", framework: "langgraph", state: "replay" }];
createServer((req, res) => {
  if (req.headers.authorization !== "Bearer " + process.env.OMEGA_BRIDGE_TOKEN) return res.writeHead(401).end("{}");
  const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.url.endsWith("/health")) return json({});
  if (req.url.endsWith("/describe")) return json({ protocol: "omega-bridge/1", agent: { language: "node" }, entries });
  if (!req.url.endsWith("/runs")) return json({});
  req.resume();
  const output = { messages: [{ type: "human", content: "Hello" }, { type: "ai", content: "Good morning" }] };
  res.writeHead(200, { "content-type": "text/event-stream" }).end("event: final\\ndata: " + JSON.stringify({ output }) + "\\n\\n");
}).listen(Number(process.env.OMEGA_BRIDGE_PORT), "127.0.0.1");
process.stdin.resume().on("end", () => process.exit(0));
`;

describe.each(e2eEngines())("keys behind Help in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let messages: string;

  beforeAll(async () => {
    ws = await workspace(`keys-behind-help-${engine}`);
    const project = path.join(ws.dir, "talk");
    mkdirSync(project);
    writeFileSync(path.join(project, "bridge.mjs"), BRIDGE);
    writeFileSync(
      path.join(project, "omega.studio.json"),
      JSON.stringify({
        name: "talk",
        entries: [],
        bridge: { command: [process.execPath, "bridge.mjs"] },
      }),
    );
    dev = await startDev(project, ws.env);
    browser = await launchEngine(engine, ws.env);
    const thread = await dev.api<{ id: string }>("/studio/v1/threads", { entryId: "talk" });
    const run = await dev.api<{ id: string }>(`/studio/v1/threads/${thread.id}/runs`, {
      input: { messages: [{ role: "user", content: "Hello" }] },
    });
    const status = async () =>
      (await dev.api<{ status: string }>(`/studio/v1/runs/${encodeURIComponent(run.id)}`)).status;
    for (let tries = 0; (await status()) !== "succeeded"; tries += 1) {
      if (tries >= 100) throw new Error(`the run did not succeed: ${await status()}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    messages = `#/t/${encodeURIComponent(thread.id)}?run=${encodeURIComponent(run.id)}&view=transcript`;
  }, 180_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function open(hash: string, ready: string): Promise<Page> {
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 800 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((to) => {
      window.location.hash = to;
    }, hash);
    await page.waitForSelector(ready);
    return page;
  }
  const hash = (page: Page) => page.evaluate(() => window.location.hash);
  const focusInHelp = (page: Page) =>
    page.evaluate(() => document.activeElement?.closest('[data-testid="help-sheet"]') !== null);
  const leave = (page: Page) =>
    page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });

  it("g then r on Home opens no chat behind it", async () => {
    const page = await open("#/", '[data-testid="recent-row"]');
    const before = await hash(page);
    await page.getByTestId("header-help").click();
    await page.getByTestId("help-sheet").waitFor();
    await page.keyboard.press("g");
    await page.keyboard.press("r");
    expect(await focusInHelp(page)).toBe(true);
    await page.keyboard.press("Escape");
    await page.getByTestId("help-sheet").waitFor({ state: "detached" });
    expect(await hash(page)).toBe(before);
    // Without Help the keys are there.
    await leave(page);
    await page.keyboard.press("g");
    await page.keyboard.press("r");
    await page.waitForFunction(
      () => document.activeElement?.getAttribute("data-testid") === "recent-row",
    );
    await page.context().close();
  }, 60_000);

  it("g over the messages of a LangGraph run switches nothing behind it, and Help lists their keys", async () => {
    const page = await open(messages, '[data-testid="bridge-chat"]');
    await leave(page);
    await page.keyboard.press("?");
    const list = page.getByTestId("help-entry-shortcuts");
    await list.waitFor();
    expect(await list.locator("kbd").allTextContents()).toEqual(["Mod+.", "g", "?"]);
    expect(await page.getByTestId("help-view-note").innerText()).toContain("These work in Chat.");
    await page.keyboard.press("g");
    await page.waitForTimeout(300);
    expect(await page.getByTestId("bridge-chat").count()).toBe(1);
    await page.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    await leave(page);
    await page.keyboard.press("g");
    await page.getByTestId("bridge-graph").waitFor();
    await page.context().close();
  }, 60_000);
});
