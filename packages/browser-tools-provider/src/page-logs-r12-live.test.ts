import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { ToolDefinition, ToolExecutionContext } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REGRESSION_CHROMIUM as CHROMIUM } from "../test/browser-regression-live-fixture.js";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolsProviderOptions, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

/**
 * Round 12 of the page logs in real Chromium: a value the page logs in the record after its name. Every credential-looking
 * value here is made up.
 */
const live = CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const script = (body: string) => `<!doctype html><title>Logs</title><body><p id="state">loading</p><script>${body}</script></body>`;
const done = `document.getElementById("state").textContent = "done";`;
const PAGES: Record<string, string> = {
  "/split": script(`console.log("password:"); console.log("made-up-value-qz9"); console.log("a plain follow-up"); ${done}`),
  "/split-level": script(`console.log("password:"); console.error("made-up-error-qz9"); console.log("made-up-log-qz9"); ${done}`),
  "/split-late": script(`console.log("password:"); setTimeout(function () { console.log("made-up-late-qz9"); ${done} }, 1500);`),
  "/split-chain": script(`console.log("token="); console.log("secret:"); console.log("made-up-chain-qz9"); console.log("a plain follow-up"); ${done}`),
  "/plain": script(`console.log("first"); console.log("second"); ${done}`),
};

let server: Server;
let origin = "";
beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PAGES[path] ?? PAGES["/plain"]!);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function rig() {
  const providerOptions = { headless: true, screenshot: false, launchOptions: { executablePath: CHROMIUM } } as OmegaBrowserToolsProviderOptions;
  const provider: OmegaPlaywrightBrowserToolsProvider = createOmegaPlaywrightBrowserToolsProvider(providerOptions);
  const tools = createBrowserToolsForProvider(provider, providerOptions) as ToolDefinition[];
  const call = async (name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return (await (tool.execute as (input: unknown, context: ToolExecutionContext) => Promise<unknown>)(input, {} as ToolExecutionContext)) as Record<string, unknown>;
  };
  const visit = async (url: string): Promise<void> => {
    await call("browser_open", { url }).catch(() => undefined);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snapshot = await call("browser_snapshot", {}).catch(() => ({}));
      if (/\bdone\b/u.test(String((snapshot as Record<string, unknown>)["textPreview"] ?? ""))) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const texts = async (): Promise<string[]> => ((await call("browser_console_messages", {}))["messages"] as { text: string }[]).map((message) => message.text);
  return { call, visit, texts, close: () => provider.close() };
}

describe.runIf(live)("a value logged in the record after its name (real Chromium)", () => {
  it("redacts the record that follows a name with no value, in the same level and within a second", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin}/split`);
      const texts = await browser.texts();
      process.stdout.write(`console texts as returned: ${JSON.stringify(texts)}\n`);
      expect(texts.join("\n")).not.toContain("made-up-value");
      expect(texts).toEqual(["password:", "[REDACTED]", "a plain follow-up"]);
    } finally { await browser.close(); }
  }, 60_000);

  it("applies to the next record only: a record of another level is kept and does not end the wait", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin}/split-level`);
      const texts = await browser.texts();
      process.stdout.write(`console texts as returned: ${JSON.stringify(texts)}\n`);
      expect(texts).toEqual(["password:", "made-up-error-qz9", "[REDACTED]"]);
    } finally { await browser.close(); }
  }, 60_000);

  it("keeps a record that comes more than a second later", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin}/split-late`);
      for (let attempt = 0; attempt < 100 && (await browser.texts()).length < 2; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await browser.texts()).toEqual(["password:", "made-up-late-qz9"]);
    } finally { await browser.close(); }
  }, 60_000);

  it("follows a chain: a redacted record that is itself a name with no value redacts the next one", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin}/split-chain`);
      const texts = await browser.texts();
      process.stdout.write(`console texts as returned: ${JSON.stringify(texts)}\n`);
      expect(texts).toEqual(["token=", "[REDACTED]", "[REDACTED]", "a plain follow-up"]);
    } finally { await browser.close(); }
  }, 60_000);

  it("leaves plain records alone", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin}/plain`);
      expect(await browser.texts()).toEqual(["first", "second"]);
    } finally { await browser.close(); }
  }, 60_000);
});
