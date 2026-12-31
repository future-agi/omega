// A chat goes from one Studio to another as a file, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run)
// against two BUILT `omega dev` servers, each with its own temp HOME/XDG and project (harness.ts); a function model.
//
//   the first Studio: two turns in Chat, then "Save as a file" in the chat's menu; the file holds both and no key
//   the second Studio, with the first one stopped: "Open a saved chat…" shows what the file holds and opens it in Chat with
//   both turns; the next question is answered with them in mind, and Graph shows what they had saved
//   a file of a newer Studio, of another program and of an agent this project lacks: one plain line each, and nothing made

import { readFileSync, writeFileSync } from "node:fs";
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

const DESK = `import { agent, createOmega } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const text = (content) => typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
const model = functionModel({ id: "desk-model", stream: true, respond: (request) =>
  text(request.messages.findLast((message) => message.role === "user").content).includes("how many") ? "You asked " + request.messages.filter((message) => message.role === "user").length + " things."
  : text(request.messages.findLast((message) => message.role === "user").content).includes("order 8") ? "Order 8 was paid back." : "Order 7 is on its way." });
export const desk = agent({ id: "desk", name: "Desk", model: "desk-model", instructions: "Help.", tools: [], memory: false });
export const app = createOmega({ agents: [desk], providers: [model] });
`;

describe.each(e2eEngines())("a chat as a file, in %s", (engine: EngineName) => {
  const spaces: Awaited<ReturnType<typeof workspace>>[] = [];
  let browser: Browser;
  let there: DevServer;
  let here: DevServer;

  const studio = async (name: string) => {
    const ws = await workspace(`${name}-${engine}`);
    spaces.push(ws);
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
    return { ws, dev: await startDev(ws.project, ws.env) };
  };

  beforeAll(async () => {
    const first = await studio("chat-file-there");
    there = first.dev;
    here = (await studio("chat-file-here")).dev;
    browser = await launchEngine(engine, first.ws.env);
  }, 180_000);

  afterAll(async () => {
    killAllDevServers();
    await browser?.close();
    for (const ws of spaces) await rm(ws.dir, { recursive: true, force: true });
  });

  async function open(dev: DevServer, width = 1440) {
    const watched = await watchedContext(browser, { viewport: { width, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate(() => {
      window.location.hash = "#/e/desk";
    });
    await page.getByTestId("chat-input").waitFor();
    return { page, watched, close: () => watched.context.close() };
  }
  const showChats = async (page: Page) => {
    const rail = page.getByTestId("threads-rail");
    if ((await rail.getAttribute("data-open")) !== "true") {
      // A phone opens the list from the header; a wide window from the list's own toggle.
      const header = page.getByTestId("header-conversations").first();
      const button = (await header.isVisible()) ? header : page.getByTestId("rail-toggle").first();
      await button.click();
    }
    await page.locator('[data-testid="threads-rail"][data-open="true"]').waitFor();
    return rail;
  };
  const picture = async (page: Page, name: string) => {
    if (engine !== "webkit")
      await page.screenshot({ path: path.join(artifactsDir(), `chat-file-${name}-${engine}.png`) });
  };
  let saved = "";

  it("is saved from the chat's menu, whole and without the key", async () => {
    const { page, watched, close } = await open(there);
    const ended = page.locator(
      '[data-testid="chat-message"][data-role="agent"][data-status="succeeded"]',
    );
    for (const [index, question] of ["Where is order 7?", "And order 8?"].entries()) {
      await page.getByTestId("chat-input").fill(question);
      await page.getByTestId("chat-input").press("Enter");
      await expect.poll(() => ended.count(), { timeout: 20_000 }).toBe(index + 1);
    }
    const rail = await showChats(page);
    await rail.getByTestId("thread-menu").first().click();
    const item = rail.getByTestId("thread-save-file");
    await expect.poll(() => item.isEnabled()).toBe(true);
    await picture(page, "menu");
    const [download] = await Promise.all([page.waitForEvent("download"), item.click()]);
    expect(download.suggestedFilename()).toBe("where-is-order-7.chat.json");
    saved = path.join(spaces[0]!.dir, "saved.chat.json");
    await download.saveAs(saved);
    expect(await rail.getByTestId("rail-notice").innerText()).toBe(
      "Saved as where-is-order-7.chat.json. In the other Studio, choose “Open a saved chat…” under its chats.",
    );
    await picture(page, "saved");
    const text = readFileSync(saved, "utf8");
    const file = JSON.parse(text) as {
      version: number;
      chat: { runs: { checkpoints: unknown[] }[] };
    };
    expect(file.version).toBe(1);
    expect(file.chat.runs).toHaveLength(2);
    expect(file.chat.runs.every((run) => run.checkpoints.length > 0)).toBe(true);
    expect(text).toContain("Order 8 was paid back.");
    expect(there.token.length).toBeGreaterThan(20);
    expect(text.includes(there.token)).toBe(false);
    expect(text.includes(spaces[0]!.dir)).toBe(false);
    expect(watched.errors).toEqual([]);
    await close();
  }, 90_000);

  it("opens in another Studio while the first one is away, and is a chat of its own there", async () => {
    there.child.kill("SIGKILL");
    const { page, watched, close } = await open(here);
    const rail = await showChats(page);
    await rail.getByTestId("thread-import-open").click();
    const sheet = page.getByTestId("import-thread");
    await sheet.getByTestId("import-thread-file").setInputFiles(saved);
    expect(await sheet.getByTestId("import-thread-preview").innerText()).toBe(
      "Where is order 7? · desk · 2 turns",
    );
    await picture(page, "sheet");
    await sheet.getByTestId("import-thread-confirm").click();
    await sheet.waitFor({ state: "detached" });
    await expect.poll(() => page.evaluate(() => window.location.hash)).toMatch(/^#\/t\//);
    const said = page.getByTestId("chat-message");
    await expect.poll(() => said.count()).toBe(4);
    const words = (await said.allInnerTexts()).join(" ");
    for (const text of [
      "Where is order 7?",
      "Order 7 is on its way.",
      "And order 8?",
      "Order 8 was paid back.",
    ])
      expect(words).toContain(text);
    expect(words).not.toContain("did not call a model");
    await picture(page, "opened-in-chat");
    const { threads } = (await here.api("/studio/v1/threads")) as { threads: { id: string }[] };
    expect(threads).toHaveLength(1);
    const history = (await here.api(`/studio/v1/threads/${threads[0]!.id}/history?limit=200`)) as {
      items: { checkpoint: unknown }[];
    };
    const file = JSON.parse(readFileSync(saved, "utf8")) as {
      chat: { runs: { checkpoints: unknown[] }[] };
    };
    expect(history.items.map((item) => item.checkpoint)).toEqual(
      file.chat.runs.flatMap((run) => run.checkpoints).reverse(),
    );
    await page.getByTestId("chat-input").fill("Tell me how many");
    await page.getByTestId("chat-input").press("Enter");
    await page.getByText("You asked 3 things.").waitFor();
    await page.getByTestId("mode-graph").click();
    await expect.poll(() => rail.getByTestId("thread-run").count()).toBe(3);
    await picture(page, "opened");
    expect(watched.errors).toEqual([]);
    expect(watched.violations).toEqual([]);
    await close();
  }, 90_000);

  it("says in one line why a file does not open, on a phone too, and makes nothing", async () => {
    const { page, close } = await open(here, 390);
    const before = ((await here.api("/studio/v1/threads")) as { threads: unknown[] }).threads
      .length;
    const rail = await showChats(page);
    await rail.getByTestId("thread-import-open").click();
    const field = page.getByTestId("import-thread-file");
    const problem = page.getByTestId("import-thread-problem");
    const text = readFileSync(saved, "utf8");
    const file = (content: string) => ({
      name: "a.chat.json",
      mimeType: "application/json",
      buffer: Buffer.from(content),
    });
    await field.setInputFiles(file(text.replace('"version":1', '"version":2')));
    expect(await problem.innerText()).toBe(
      "That chat was saved by a newer Studio. Update Omega here, then open it again.",
    );
    await field.setInputFiles(file(JSON.stringify({ name: "package" })));
    await expect.poll(() => problem.innerText()).toContain("That file is not a saved chat");
    await field.setInputFiles(file(text.replace('"entryId":"desk"', '"entryId":"billing"')));
    await page.getByTestId("import-thread-confirm").click();
    await expect
      .poll(() => problem.innerText())
      .toContain("This project has no agent named “billing”");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await picture(page, "refused-390");
    expect(((await here.api("/studio/v1/threads")) as { threads: unknown[] }).threads).toHaveLength(
      before,
    );
    await close();
  }, 90_000);
});
