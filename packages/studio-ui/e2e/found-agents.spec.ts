// Agents of other frameworks and in a process of their own, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per
// run) against the built `omega dev`: a question is typed as it is, stands in its turn, and a LangGraph state is started
// with a part of it. The agents are one small process that speaks omega-bridge/1 and names the frameworks; no model.

import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S, waitForRunStatus } from "../src/testing/page-objects.js";
import {
  artifactsDir,
  type DevServer,
  e2eEngines,
  type EngineName,
  launchEngine,
  startDev,
  type WatchedContext,
  watchedContext,
  workspace,
} from "./harness.js";

const BRIDGE = `
import { createServer } from "node:http";
const text = { type: "string" };
const entries = [
  { id: "greeter", label: "Greeter", framework: "openai-agents", state: "replay", inputSchema: { oneOf: [text, { type: "array", items: { type: "object" } }] } },
  { id: "shelf", label: "Shelf", framework: "strands-agents", state: "replay" },
  { id: "facts", label: "Facts", framework: "langgraph", state: "replay", inputSchema: { type: "object", required: ["question", "answer"], properties: { question: text, answer: text } } },
];
const read = (req) => new Promise((done) => { let all = ""; req.on("data", (part) => { all += part; }); req.on("end", () => done(all)); });
createServer(async (req, res) => {
  if (req.headers.authorization !== "Bearer " + process.env.OMEGA_BRIDGE_TOKEN) return res.writeHead(401).end("{}");
  const json = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (req.url.endsWith("/health")) return json({});
  if (req.url.endsWith("/describe")) return json({ protocol: "omega-bridge/1", agent: { language: "node" }, entries });
  const run = JSON.parse((await read(req)) || "{}");
  if (!req.url.endsWith("/runs")) return json({});
  const good = run.entryId === "facts" ? typeof run.input === "object" : typeof run.input === "string";
  const said = run.entryId === "facts" ? run.input.question : run.input;
  const frame = good ? ["final", { output: "I was asked: " + said }] : ["error", { message: "wrong input" }];
  res.writeHead(200, { "content-type": "text/event-stream" }).end("event: " + frame[0] + "\\ndata: " + JSON.stringify(frame[1]) + "\\n\\n");
}).listen(Number(process.env.OMEGA_BRIDGE_PORT), "127.0.0.1");
process.stdin.resume().on("end", () => process.exit(0));
`;

describe.each(e2eEngines())("agents of other frameworks in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;

  beforeAll(async () => {
    ws = await workspace(`found-agents-${engine}`);
    const project = path.join(ws.dir, "agents");
    mkdirSync(project);
    writeFileSync(path.join(project, "bridge.mjs"), BRIDGE);
    writeFileSync(
      path.join(project, "omega.studio.json"),
      JSON.stringify({
        name: "agents",
        entries: [],
        bridge: { command: [process.execPath, "bridge.mjs"] },
      }),
    );
    dev = await startDev(project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 180_000);

  afterAll(async () => {
    dev?.child.kill("SIGKILL");
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  }, 60_000);

  async function open(
    entry: string,
    width = 1280,
  ): Promise<{ watched: WatchedContext; page: Page }> {
    const watched = await watchedContext(browser, {
      viewport: { width, height: width < 600 ? 844 : 800 },
    });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((id) => {
      window.location.hash = `#/e/${id}`;
    }, entry);
    await page.waitForSelector(S.runSubmit);
    return { watched, page };
  }
  async function finish(watched: WatchedContext): Promise<void> {
    expect(watched.elsewhere, "non-loopback requests").toEqual([]);
    expect(watched.violations, "CSP violations").toEqual([]);
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }
  const asked = (page: Page) => page.getByTestId("turn-input").allInnerTexts();

  it.each([
    ["greeter", 1280],
    ["shelf", 1280],
    ["shelf", 390],
  ] as const)(
    "%s takes a question as it is typed, and each turn shows its own (%i px)",
    async (entry, width) => {
      const { watched, page } = await open(entry, width);
      const questions = ["When are you open on Saturday?", "And on Sunday?"];
      for (const [at, question] of questions.entries()) {
        await page.locator(".composer textarea").fill(question);
        await page.locator(S.runSubmit).click();
        await page.getByText(`I was asked: ${question}`).first().waitFor();
        await waitForRunStatus(page, "succeeded");
        await expect.poll(() => asked(page)).toEqual(questions.slice(0, at + 1));
      }
      await page.reload();
      await expect.poll(() => asked(page)).toEqual(questions);
      if (engine !== "webkit")
        await page.screenshot({
          path: path.join(artifactsDir(), `found-${entry}-${width}-${engine}.png`),
        });
      await finish(watched);
    },
    60_000,
  );

  it("starts a LangGraph state with a part of it, and names no text where the graph takes fields", async () => {
    const { watched, page } = await open("facts");
    // None is needed, and all are there to fill in.
    await page.locator(S.field("/question")).waitFor();
    expect(await page.locator(S.field("/answer")).isVisible()).toBe(true);
    if (engine !== "webkit")
      await page.screenshot({ path: path.join(artifactsDir(), `found-facts-1280-${engine}.png`) });
    await page.locator(S.runSubmit).click();
    await page.getByText("Fill in at least one field first.").waitFor();
    expect(await asked(page)).toEqual([]);
    await page.keyboard.type("Opening hours?");
    await page.locator(S.runSubmit).click();
    await page.getByText("I was asked: Opening hours?").first().waitFor();
    await waitForRunStatus(page, "succeeded");
    expect(await asked(page)).toEqual(["Opening hours?"]);
    await finish(watched);
  }, 60_000);
});
