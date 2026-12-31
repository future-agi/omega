// A decision in Chat, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT `omega dev`
// with a temp HOME/XDG (harness.ts); a function model that asks to pay back twice.
//
//   while it waits, the tab's title begins with it, also in another window; after the answer it does not
//   the approval and the rejection are one line each with their reason, in this window, in the other one and after a reload

import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

const DESK = `import { agent, createOmega, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const pay = (id, euro) => ({ toolCalls: [{ id, name: "pay_back", arguments: { euro } }] });
const model = functionModel({ id: "desk-model", stream: true, respond: (request) => {
  const answers = request.messages.filter((message) => message.role === "tool").length;
  return answers === 0 ? pay("call_1", 100) : answers === 1 ? pay("call_2", 300) : "That is all.";
} });
const payBack = tool({ name: "pay_back", description: "Pays money back.", annotations: { destructive: true, readOnly: false },
  inputSchema: { type: "object", properties: { euro: { type: "number" } }, required: ["euro"] }, execute: async ({ euro }) => ({ paid: euro }) });
export const desk = agent({ id: "desk", name: "Desk", model: "desk-model", instructions: "Help.", tools: [payBack], memory: false });
export const app = (studio) => createOmega({ ...studio, agents: [desk], providers: [model] });
`;

describe.each(e2eEngines())("the decisions of a chat, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`decision-lines-${engine}`);
    writeFileSync(path.join(ws.project, "desk.mjs"), DESK);
    writeFileSync(
      path.join(ws.project, "omega.studio.json"),
      JSON.stringify({
        name: "desk",
        entries: [
          { id: "desk", kind: "agent", module: "./desk.mjs", export: "desk", label: "Desk" },
        ],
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

  async function open(hash: string, width = 1280) {
    const watched = await watchedContext(browser, { viewport: { width, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((to) => {
      window.location.hash = to;
    }, hash);
    return { page, close: () => watched.context.close() };
  }
  const lines = async (page: Page) =>
    (await page.getByTestId("chat-decision-line").allInnerTexts()).map((line) =>
      line.replace(/ · \d{1,2}:\d{2}( [AP]M)?/, "").replace(/\s+/g, " "),
    );
  const card = (page: Page) => page.locator('[data-testid="decision"][data-kind="tool"]');

  it("says each one with its reason, and in the tab's title that something waits", async () => {
    const { page, close } = await open("#/e/desk");
    await page.getByTestId("chat-input").fill("Please pay it back");
    await page.getByTestId("chat-input").press("Enter");
    await card(page).waitFor();
    await expect.poll(() => page.title()).toMatch(/^1 waiting — /);
    const other = await open("#/");
    await expect.poll(() => other.page.title()).toMatch(/^1 waiting — /);

    await page.getByTestId("decision-reason").fill("The parcel was late.");
    await page.getByTestId("decision-approve").click();
    await expect
      .poll(() => lines(page))
      .toEqual(["Approved by you · pay_back “The parcel was late.”"]);
    await expect.poll(() => card(page).innerText()).toContain("300");
    await page.getByTestId("decision-reason").fill("Too much.");
    await page.getByTestId("decision-reject").click();
    const both = [
      "Approved by you · pay_back “The parcel was late.”",
      "Rejected by you · pay_back “Too much.”",
    ];
    await expect.poll(() => lines(page)).toEqual(both);
    await page.getByText("That is all.").first().waitFor();
    await expect.poll(() => page.title()).not.toContain("waiting");
    await expect.poll(() => other.page.title()).not.toContain("waiting");
    await other.close();
    if (engine !== "webkit")
      await page.screenshot({ path: path.join(artifactsDir(), `decision-lines-${engine}.png`) });

    // A page opened later knows them too, at a phone's width as well.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect.poll(() => lines(page)).toEqual(both);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    if (engine !== "webkit")
      await page.screenshot({
        path: path.join(artifactsDir(), `decision-lines-390-${engine}.png`),
      });
    await close();
  }, 90_000);
});
