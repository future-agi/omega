import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { ToolDefinition, ToolExecutionContext } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REGRESSION_CHROMIUM as CHROMIUM } from "../test/browser-regression-live-fixture.js";
import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolsProviderOptions, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

/**
 * The page-log repairs in real Chromium: the take-over window, console redaction, request size budget, session
 * rebind, the refused document, event streams and two tabs. Every secret-looking value here is made up.
 */
const script = (body: string) => `<!doctype html><title>Logs</title><body><p id="state">loading</p><script>${body}</script></body>`;
const done = `document.getElementById("state").textContent = "done";`;
const LONG_PATH = "p".repeat(8000);

const PAGES: Record<string, (origin: { readonly a: string; readonly b: string }) => string> = {
  "/clean": () => script(done),
  "/cors": ({ b }) => script(`fetch(${JSON.stringify(`${b}/nocors?key=made-up-cors`)}).catch(() => undefined).then(() => { ${done} });`),
  "/long-paths": () => script(`Promise.all(Array.from({ length: 120 }, (_, i) => fetch("/api/${LONG_PATH}" + i).then((r) => r.text()))).then(() => { ${done} });`),
  "/session": () => script(`console.log("made-up-a"); ${done}`),
  "/session-b": () => script(`console.log("made-up-b"); ${done}`),
  "/sse": () => script(`new EventSource("/stream"); ${done}`),
  "/two-a": () => script(`fetch("/api/tab-a-only").then((r) => r.text()).then(() => { ${done} });`) + `<a id="pop" href="/two-b" target="_blank">popup</a>`,
  "/two-b": () => script(`fetch("/api/tab-b-only").then((r) => r.text()).then(() => { ${done} });`),
};

let servers: Server[] = [];
const origin = { a: "", b: "" };

function handle(request: IncomingMessage, response: ServerResponse): void {
  const path = new URL(request.url ?? "/", "http://x").pathname;
  if (path === "/stream") {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.write("data: hello\n\n");
    return;
  }
  if (path.startsWith("/api/") || path.startsWith("/blocked/")) {
    response.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
    response.end("{\"items\":[1,2,3]}");
    return;
  }
  const page = PAGES[path] ?? PAGES["/clean"]!;
  response.writeHead(200, { "content-type": "text/html" });
  response.end(page(origin));
}

async function serve(): Promise<string> {
  const server = createServer(handle);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  origin.a = await serve();
  origin.b = await serve();
});
afterAll(async () => {
  for (const server of servers) server.closeAllConnections();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  servers = [];
});

function rig(options: Partial<OmegaBrowserToolsProviderOptions> = {}) {
  const providerOptions = { headless: true, screenshot: false, launchOptions: { executablePath: CHROMIUM }, ...options } as OmegaBrowserToolsProviderOptions;
  const provider: OmegaPlaywrightBrowserToolsProvider = createOmegaPlaywrightBrowserToolsProvider(providerOptions);
  const tools = createBrowserToolsForProvider(provider, providerOptions) as ToolDefinition[];
  const context = {} as ToolExecutionContext;
  const call = async (name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return (await (tool.execute as (input: unknown, context: ToolExecutionContext) => Promise<unknown>)(input, context)) as Record<string, unknown>;
  };
  const visit = async (url: string): Promise<void> => {
    await call("browser_open", { url }).catch(() => undefined);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const snapshot = await call("browser_snapshot", {}).catch(() => ({}));
      if (/\bdone\b/u.test(String((snapshot as Record<string, unknown>)["textPreview"] ?? ""))) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  /** Runs script in the live page the way a person's own input would: outside the agent's tool calls. */
  const inPage = async (body: string): Promise<void> => {
    const page = await (provider as unknown as { getPage(): Promise<{ evaluate(body: string): Promise<unknown> }> }).getPage();
    await page.evaluate(body);
    await new Promise((resolve) => setTimeout(resolve, 400));
  };
  return { provider, call, visit, inPage, close: () => provider.close() };
}

type Row = Record<string, unknown>;
const rows = (result: Record<string, unknown>, key: "messages" | "requests"): Row[] => result[key] as Row[];

describe("take-over window (real Chromium)", () => {
  it("console text and request paths made while agent input is locked are not returned after the unlock", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin.a}/clean`);
      browser.provider.lockAgentInput();
      await browser.inPage(`console.log("made-up-takeover"); fetch("/api/takeover-path").then((r) => r.text());`);
      browser.provider.unlockAgentInput();
      await browser.inPage(`console.log("made-up-after"); fetch("/api/after-path").then((r) => r.text());`);
      const consoleText = JSON.stringify(await browser.call("browser_console_messages", {}));
      const networkText = JSON.stringify(await browser.call("browser_network_requests", {}));
      expect(consoleText).not.toContain("made-up-takeover");
      expect(networkText).not.toContain("takeover-path");
      expect(consoleText).toContain("made-up-after");
      expect(networkText).toContain("/api/after-path");
    } finally { await browser.close(); }
  }, 60_000);

  it("events produced just before the unlock are not returned", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin.a}/clean`);
      browser.provider.lockAgentInput();
      const page = await (browser.provider as unknown as { getPage(): Promise<{ evaluate(body: string): Promise<unknown> }> }).getPage();
      await page.evaluate(`console.log("made-up-edge"); fetch("/api/edge-path").then((r) => r.text());`);
      browser.provider.unlockAgentInput();
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(JSON.stringify(await browser.call("browser_console_messages", {}))).not.toContain("made-up-edge");
      expect(JSON.stringify(await browser.call("browser_network_requests", {}))).not.toContain("edge-path");
    } finally { await browser.close(); }
  }, 60_000);

  it("a lock that begins while the network read waits for in-flight sizes refuses the result", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin.a}/sse`);
      const read = browser.call("browser_network_requests", {});
      browser.provider.lockAgentInput();
      browser.provider.unlockAgentInput();
      await expect(read).rejects.toThrow();
    } finally { await browser.close(); }
  }, 60_000);
});

describe("console redaction (real Chromium)", () => {
  it("a browser-written CORS message keeps the blocked URL's origin and path and drops its query", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin.a}/cors`);
      const result = await browser.call("browser_console_messages", {});
      const text = JSON.stringify(result);
      expect(text).not.toContain("made-up-cors");
      expect(rows(result, "messages").some((m) => String(m["text"]).includes(`${origin.b}/nocors`))).toBe(true);
    } finally { await browser.close(); }
  }, 60_000);
});

describe("request size budget (real Chromium)", () => {
  it("a request URL longer than 2048 characters is cut at capture and the result stays inside the per-call budget", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin.a}/long-paths`);
      const result = await browser.call("browser_network_requests", { maxRequests: 200 });
      for (const record of rows(result, "requests")) expect(String(record["url"]).length).toBeLessThanOrEqual(2048 + 64);
      expect(rows(result, "requests").some((r) => /\[omega truncated \d+ chars\]$/u.test(String(r["url"])))).toBe(true);
      expect(JSON.stringify(result).length).toBeLessThan(110_000);
      expect(result["truncated"]).toBe(true);
    } finally { await browser.close(); }
  }, 60_000);
});

describe("session rebind (real Chromium)", () => {
  it("logs of session A are not readable after the provider is bound to session B", async () => {
    const browser = rig();
    try {
      browser.provider.bindSession("session-a");
      await browser.visit(`${origin.a}/session`);
      expect(JSON.stringify(await browser.call("browser_console_messages", {}))).toContain("made-up-a");
      browser.provider.bindSession("session-b");
      const after = JSON.stringify(await browser.call("browser_console_messages", {}));
      expect(after).not.toContain("made-up-a");
      expect(rows(await browser.call("browser_network_requests", {}), "requests")).toEqual([]);
      await browser.visit(`${origin.a}/session-b`);
      expect(JSON.stringify(await browser.call("browser_console_messages", {}))).toContain("made-up-b");
    } finally { await browser.close(); }
  }, 60_000);
});

describe("refused live document (real Chromium)", () => {
  it("a refused document with a path past 2048 characters still shows only its origin as the result url", async () => {
    const browser = rig({ denyRequestUrl: (url) => url.includes("/blocked/") });
    try {
      await browser.call("browser_open", { url: `${origin.b}/blocked/${"q".repeat(3000)}` }).catch(() => undefined);
      expect((await browser.call("browser_network_requests", {}))["url"]).toBe(origin.b);
    } finally { await browser.close(); }
  }, 60_000);

  it("when the live document was a refused request, the result's top-level url is the origin only", async () => {
    const browser = rig({ denyRequestUrl: (url) => url.includes("/blocked/") });
    try {
      await browser.call("browser_open", { url: `${origin.b}/blocked/page?key=made-up-doc` }).catch(() => undefined);
      const network = await browser.call("browser_network_requests", {});
      const console_ = await browser.call("browser_console_messages", {});
      expect(network["url"]).toBe(origin.b);
      expect(console_["url"]).toBe(origin.b);
      for (const result of [network, console_]) {
        expect(JSON.stringify(result)).not.toContain("/blocked");
        expect(JSON.stringify(result)).not.toContain("made-up-doc");
      }
    } finally { await browser.close(); }
  }, 60_000);
});

describe("event streams and tabs (real Chromium)", () => {
  it("an open event stream does not hold the network read for the 500 ms wait", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin.a}/sse`);
      await new Promise((resolve) => setTimeout(resolve, 600));
      const started = Date.now();
      const result = await browser.call("browser_network_requests", {});
      expect(Date.now() - started).toBeLessThan(400);
      expect(rows(result, "requests").some((r) => r["resourceType"] === "eventsource")).toBe(true);
    } finally { await browser.close(); }
  }, 60_000);

  it("each tab lists only its own requests", async () => {
    const browser = rig();
    try {
      await browser.visit(`${origin.a}/two-a`);
      const tabs = (await browser.call("browser_list_tabs", {}))["tabs"] as { id: string }[];
      const firstId = tabs[0]!.id;
      await browser.call("browser_click", { selector: "#pop" });
      let popup = "";
      for (let attempt = 0; attempt < 50 && !popup.includes("tab-b-only"); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        popup = JSON.stringify(await browser.call("browser_network_requests", {}));
      }
      expect(popup).toContain("/api/tab-b-only");
      expect(popup).not.toContain("tab-a-only");
      await browser.call("browser_activate_tab", { id: firstId });
      const first = JSON.stringify(await browser.call("browser_network_requests", {}));
      expect(first).toContain("/api/tab-a-only");
      expect(first).not.toContain("tab-b-only");
    } finally { await browser.close(); }
  }, 90_000);
});
