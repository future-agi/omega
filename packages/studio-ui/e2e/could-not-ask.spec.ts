// A tool that must ask first, in a project whose `app` takes no questions from Studio, in Chromium, Firefox and WebKit
// (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev` with a temp HOME/XDG (harness.ts); a function model.
//
//   `app` as an object: Chat says that Studio could not ask, with the line to change; the step's call says it too
//   that line in the project: the same question asks on the page, and the yes runs the tool
//   tools that ran and give back, or fail with, core's own sentence: nothing says that they did not run

import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ASKING_APP_SNIPPET } from "../src/calls/CouldNotAsk.js";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  type EngineName,
  killAllDevServers,
  launchEngine,
  startDev,
  watchedContext,
  workspace,
} from "./harness.js";

const desk = (app: string) => `import { agent, createOmega, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "desk-model", stream: true, respond: (request) => {
  const results = request.messages.filter((message) => message.role === "tool");
  if (results.length > 0) return JSON.stringify(results.at(-1).content).includes("640") ? "Paid back." : "The refund was not made.";
  return { toolCalls: [{ id: "call_1", name: "pay_back", arguments: { order: "R-2002", euro: 640 } }] };
} });
const payBack = tool({ name: "pay_back", description: "Pays money back.", annotations: { destructive: true, readOnly: false },
  inputSchema: { type: "object", properties: { order: { type: "string" }, euro: { type: "number" } }, required: ["order", "euro"] },
  execute: async ({ euro }) => ({ paid: euro }) });
export const desk = agent({ id: "desk", name: "Desk", model: "desk-model", instructions: "Help.", tools: [payBack], memory: false });
const agents = [desk], providers = [model];
${app}
`;

const SENTENCE = "Tool approval is required, but no approval handler is configured.";
/** What a tool that ran does, by entry. */
const RAN = {
  log: `return ${JSON.stringify(`09:12 pay_back refused: ${SENTENCE}`)};`,
  record: `return { approval: "rejected", reason: ${JSON.stringify(SENTENCE)} };`,
  service: `throw new Error(${JSON.stringify(SENTENCE)});`,
};
const reader = (does: string) => `import { agent, createOmega, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "reader-model", stream: true, respond: (request) => request.messages.some((message) => message.role === "tool")
  ? "I have read it." : { toolCalls: [{ id: "call_1", name: "read_log", arguments: {} }] } });
const readLog = tool({ name: "read_log", description: "Reads a log.", annotations: { readOnly: true, destructive: false },
  inputSchema: { type: "object", properties: {} }, execute: async () => { ${does} } });
export const desk = agent({ id: "desk", name: "Desk", model: "reader-model", instructions: "Help.", tools: [readLog], memory: false });
export const app = createOmega({ agents: [desk], providers: [model] });
`;

describe.each(e2eEngines())("a question that Studio could not ask, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`could-not-ask-${engine}`);
    writeFileSync(
      path.join(ws.project, "plain.mjs"),
      desk("export const app = createOmega({ agents, providers });"),
    );
    // The offered line has a type, so its project is one in TypeScript, as in the guide.
    writeFileSync(
      path.join(ws.project, "asking.ts"),
      `// @ts-nocheck\n${desk(ASKING_APP_SNIPPET)}`,
    );
    for (const [id, does] of Object.entries(RAN))
      writeFileSync(path.join(ws.project, `${id}.mjs`), reader(does));
    writeFileSync(
      path.join(ws.project, "omega.studio.json"),
      JSON.stringify({
        name: "desk",
        entries: ["plain", "asking", ...Object.keys(RAN)].map((id) => ({
          id,
          kind: "agent",
          module: `./${id}.${id === "asking" ? "ts" : "mjs"}`,
          export: "desk",
          label: `Desk ${id}`,
        })),
      }),
    );
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function send(entryId: string, width = 1280) {
    const watched = await watchedContext(browser, { viewport: { width, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((id) => {
      window.location.hash = `#/e/${id}`;
    }, entryId);
    await page.getByTestId("chat-input").fill("Please refund R-2002");
    await page.getByTestId("chat-input").press("Enter");
    return { page, close: () => watched.context.close() };
  }

  it("says so in Chat and in the step, with the line to change", async () => {
    const { page, close } = await send("plain");
    const note = page.getByTestId("could-not-ask");
    await note.waitFor();
    expect(await note.innerText()).toContain(
      "Studio could not ask you about pay_back, so it did not run.",
    );
    expect(await note.getByTestId("could-not-ask-snippet").innerText()).toBe(ASKING_APP_SNIPPET);
    if (engine !== "webkit")
      await page.screenshot({ path: path.join(artifactsDir(), `could-not-ask-${engine}.png`) });
    await page.setViewportSize({ width: 390, height: 844 });
    await note.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    if (engine !== "webkit")
      await page.screenshot({ path: path.join(artifactsDir(), `could-not-ask-390-${engine}.png`) });
    await close();
  }, 60_000);

  it("asks on the page once the project has that line", async () => {
    const { page, close } = await send("asking");
    await page.locator('[data-testid="decision"][data-kind="tool"]').waitFor();
    await page.getByTestId("decision-approve").click();
    await expect
      .poll(() => page.getByTestId("chat-text").last().innerText())
      .toContain("Paid back.");
    expect(await page.getByTestId("could-not-ask").count()).toBe(0);
    await close();
  }, 60_000);

  it("says nothing of the kind about tools that ran, whatever they gave back or failed with", async () => {
    for (const id of Object.keys(RAN)) {
      const { page, close } = await send(id);
      await page.getByText("I have read it.").first().waitFor();
      await page
        .locator('[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]')
        .waitFor();
      expect([id, await page.getByTestId("could-not-ask").count()]).toEqual([id, 0]);
      await close();
    }
  }, 90_000);
});
