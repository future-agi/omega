// A model provider that refuses, in Chromium, Firefox and WebKit (STUDIO_E2E_ENGINES picks one per run) against the BUILT
// `omega dev` with a temp HOME/XDG (harness.ts). The provider is a server of this test that only refuses, in the published
// words of real ones. The card says its sentence and what to do, a failed tool shows what it was given, and the turn's menu
// says that running it again does everything again.

import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STUDIO_SELECTORS as S } from "../src/testing/page-objects.js";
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

const ANSWERS: Readonly<Record<string, readonly [status: number, body: unknown]>> = {
  "case-credit": [
    400,
    {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Your credit balance is too low to access this API.",
      },
    },
  ],
  "case-long": [
    400,
    {
      error: {
        message: "This model's maximum context length is 128000 tokens.",
        code: "context_length_exceeded",
      },
    },
  ],
  "case-model": [
    404,
    { error: { message: "The model `gpt-9` does not exist.", code: "model_not_found" } },
  ],
};

const letter = (
  address: string,
) => `import { agent, agentStep, chatCompletionsModel, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
const model = chatCompletionsModel({ id: "own-gateway", model: "gpt-9", baseUrl: ${JSON.stringify(address)}, apiKey: "made-up-key" });
const writer = agent({ id: "writer", name: "Writer", model: "own-gateway", instructions: "Write.", memory: false });
const book = tool({ name: "book", description: "Books a table.", inputSchema: { type: "object", additionalProperties: true },
  execute: async () => { throw new Error("The table is taken."); } });
export const workflow = defineWorkflow({ id: "letter", name: "Letter", steps: [inputStep("input"), agentStep("write", writer), outputStep("done")] });
export const table = defineWorkflow({ id: "table", name: "Table", steps: [inputStep("input"),
  toolStep("book", book, { label: "Book", arguments: { table: 7, guest: "{{input.guest}}" } }), outputStep("done")] });
export const app = createOmega({ agents: [writer], tools: [book], providers: [model], trace: new InMemoryTraceSink() });
`;

describe.each(e2eEngines())("a failed step, in %s", (engine: EngineName) => {
  let ws: Awaited<ReturnType<typeof workspace>>;
  let dev: DevServer;
  let browser: Browser;
  let provider: Server;

  beforeAll(async () => {
    provider = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += String(chunk);
      });
      request.on("end", () => {
        const [status, answer] = ANSWERS[
          Object.keys(ANSWERS).find((name) => body.includes(name)) ?? ""
        ] ?? [500, { error: { message: "no such case" } }];
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((ready) => {
      provider.listen(0, "127.0.0.1", ready);
    });
    ws = await workspace(`provider-says-${engine}`);
    const address = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    writeFileSync(path.join(ws.project, "letter.mjs"), letter(address));
    const inputSchema = (name: string) => ({
      type: "object",
      properties: { [name]: { type: "string" } },
      required: [name],
    });
    writeFileSync(
      path.join(ws.project, "omega.studio.json"),
      JSON.stringify({
        name: "Letters",
        entries: [
          {
            id: "letter",
            kind: "workflow",
            module: "./letter.mjs",
            export: "workflow",
            inputSchema: inputSchema("about"),
          },
          {
            id: "table",
            kind: "workflow",
            module: "./letter.mjs",
            export: "table",
            inputSchema: inputSchema("guest"),
          },
        ],
      }),
    );
    dev = await startDev(ws.project, ws.env);
    browser = await launchEngine(engine, ws.env);
  }, 120_000);

  afterAll(async () => {
    killAllDevServers();
    provider?.close();
    await browser?.close();
    if (ws !== undefined) await rm(ws.dir, { recursive: true, force: true });
  });

  async function failed(entry: string, field: string, value: string) {
    const watched = await watchedContext(browser, { viewport: { width: 1280, height: 900 } });
    const page = await watched.context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(dev.link);
    await page.waitForSelector('[data-testid="studio"][data-gate="ready"]');
    await page.evaluate((id) => {
      location.hash = `#/e/${id}`;
    }, entry);
    await page.locator(S.field(`/${field}`)).fill(value);
    await page.locator(S.runSubmit).click();
    const card = page.getByTestId("failure-card");
    await card.waitFor({ timeout: 40_000 });
    return { page, card, watched };
  }

  it("says the provider's sentence and what to do, and no JSON", async () => {
    for (const [name, sentence, next] of [
      ["case-credit", "Your credit balance is too low to access this API.", "Add credit"],
      ["case-long", "This model's maximum context length is 128000 tokens.", "less text"],
      ["case-model", "The model `gpt-9` does not exist.", "Correct the model's name"],
    ] as const) {
      const { page, card, watched } = await failed("letter", "about", name);
      expect(await card.getByTestId("failure-error").innerText()).toBe(sentence);
      expect(await card.getByTestId("failure-next").innerText()).toContain(next);
      const words = await page.locator("body").innerText();
      expect(words).not.toContain('{"');
      await page.screenshot({
        path: path.join(artifactsDir(), `failure-${name}-${engine}.png`),
      });
      expect(watched.errors, "page errors").toEqual([]);
      await watched.context.close();
    }
  }, 180_000);

  it("shows what a failed tool was given, and says in the menu what running it again does", async () => {
    const { page, card, watched } = await failed("table", "guest", "Lind");
    expect(await card.getByTestId("failure-error").innerText()).toContain("The table is taken.");
    await card.getByTestId("failure-given-toggle").click();
    await expect.poll(() => card.innerText()).toMatch(/"table": 7[\s\S]*"guest": "Lind"/);
    await page.getByTestId("turn-menu").last().click();
    const again = page.getByTestId("turn-action-run-again");
    expect(await again.innerText()).toContain("happens again");
    // Each item of the list has a place of its own, the one with a word under it too.
    const places = await page
      .locator(
        '[data-testid="turn-menu-list"] [role="menuitem"], .turn-menu-list [role="menuitem"]',
      )
      .evaluateAll((all) => all.map((item) => item.getBoundingClientRect()));
    expect(places.length).toBeGreaterThan(5);
    for (const [at, place] of places.entries())
      if (at > 0) expect(place.top).toBeGreaterThanOrEqual(places[at - 1]!.bottom - 1);
    const words = again.locator(".turn-menu-why");
    const [outer, inner] = [(await again.boundingBox())!, (await words.boundingBox())!];
    expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height + 1);
    await page.screenshot({ path: path.join(artifactsDir(), `failure-tool-given-${engine}.png`) });
    expect(watched.errors, "page errors").toEqual([]);
    await watched.context.close();
  }, 90_000);
});
