import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { ToolDefinition, ToolExecutionContext } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REGRESSION_CHROMIUM as CHROMIUM } from "../test/browser-regression-live-fixture.js";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider, type BrowserConsequentialRequest, type OmegaBrowserToolsProviderOptions, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

/**
 * Round 5 of the page logs in real Chromium: how a logged object's text comes back, the console text that names a
 * refused URL, and the incomplete-scan id. Every credential-looking value here is made up.
 */
const script = (body: string) => `<!doctype html><title>Logs</title><body><p id="state">loading</p><script>${body}</script></body>`;
const done = `document.getElementById("state").textContent = "done";`;
const PAGES: Record<string, string> = {
  "/clean": script(done) + `<button id="go" type="button">Go</button>`,
  "/object": script(`console.log({passphrase: 'two made-up words'}); console.log({a: {token: 'two made-up words', n: 1}}); console.log('passphrase:', 'two made-up words'); console.log("passphrase: two made-up words"); ${done}`),
  "/refused-url": script(`var url = location.origin + "/blocked/frag?key=made-up-f#made-up-fragment"; fetch(url).catch(function () { console.log("request failed for " + String(url)); console.error(new TypeError("Failed to fetch " + url)); }).then(function () { ${done} });`),
};

let server: Server;
let origin = "";
beforeAll(async () => {
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    response.writeHead(200, { "content-type": "text/html" });
    response.end(PAGES[path] ?? PAGES["/clean"]!);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function rig(options: Partial<OmegaBrowserToolsProviderOptions> & { readonly approvePage?: boolean } = {}) {
  const asked: BrowserConsequentialRequest[] = [];
  const { approvePage, ...rest } = options;
  const providerOptions = {
    headless: true, screenshot: false, launchOptions: { executablePath: CHROMIUM }, ...rest,
    ...(approvePage === undefined ? {} : { confirmPageContent: async (request: BrowserConsequentialRequest) => { asked.push(request); return approvePage; } }),
  } as OmegaBrowserToolsProviderOptions;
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
  return { provider, asked, call, visit, close: () => provider.close() };
}

type Row = Record<string, unknown>;
const rows = (result: Record<string, unknown>, key: "messages" | "requests"): Row[] => result[key] as Row[];

describe("logged objects and the redactor (real Chromium)", () => {
  it("console.log({passphrase: 'two made-up words'}) keeps no word of the value", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin}/object`);
      const messages = rows(await browser.call("browser_console_messages", {}), "messages");
      process.stdout.write(`console texts as returned: ${JSON.stringify(messages.map((message) => message["text"]))}\n`);
      expect(messages.length).toBeGreaterThanOrEqual(4);
      const text = JSON.stringify(messages);
      expect(text).not.toContain("made-up");
      expect(text).not.toContain("words");
    } finally { await browser.close(); }
  }, 60_000);
});

describe("console text that names a refused URL (real Chromium)", () => {
  it("keeps the record, drops the path and fragment, and the network log lists the request refused", async () => {
    const browser = rig({ denyRequestUrl: (url) => url.includes("/blocked/") });
    try {
      await browser.visit(`${origin}/refused-url`);
      const consoleResult = await browser.call("browser_console_messages", {});
      const messages = rows(consoleResult, "messages");
      process.stdout.write(`console texts after the refusal: ${JSON.stringify(messages.map((message) => message["text"]))}\n`);
      const naming = messages.filter((message) => String(message["text"]).includes("request failed for") || String(message["text"]).includes("Failed to fetch"));
      expect(naming.length).toBeGreaterThanOrEqual(2);
      expect(naming.some((message) => String(message["text"]).includes(origin))).toBe(true);
      expect(JSON.stringify(consoleResult)).not.toContain("/blocked");
      expect(JSON.stringify(consoleResult)).not.toContain("made-up-fragment");
      expect(JSON.stringify(consoleResult)).not.toContain("made-up-f");
      const network = await browser.call("browser_network_requests", {});
      const refused = rows(network, "requests").filter((request) => request["refused"] === true);
      expect(refused).toHaveLength(1);
      expect(refused[0]!["url"]).toBe(origin);
    } finally { await browser.close(); }
  }, 60_000);
});

describe("the incomplete-scan id (real Chromium)", () => {
  it("an approval of one incomplete result does not cover another with the same skipped length and position but different text", async () => {
    const browser = rig({ approvePage: true });
    try {
      await browser.visit(`${origin}/clean`);
      const big = "a".repeat(2_100_000);
      const tailWith = (middle: string) => `${"q".repeat(80_000)}${middle}${"q".repeat(80_000)}`;
      const internals = browser.provider as unknown as { consoleMessages: () => Promise<unknown> };
      let tail = tailWith("one");
      internals.consoleMessages = async () => ({ url: `${origin}/clean`, text: big, tail });
      await browser.call("browser_console_messages", {});
      await browser.call("browser_click", { selector: "#go" });
      expect(browser.asked.map((request) => request.kinds)).toEqual([["page-content"]]);
      // The same result again: already answered, nothing asked.
      await browser.call("browser_console_messages", {});
      await browser.call("browser_click", { selector: "#go" });
      expect(browser.asked).toHaveLength(1);
      // The same length and position, text that differs in the middle of the skipped string: asked again.
      tail = tailWith("two");
      await browser.call("browser_console_messages", {});
      await browser.call("browser_click", { selector: "#go" });
      expect(browser.asked).toHaveLength(2);
    } finally { await browser.close(); }
  }, 90_000);
});
