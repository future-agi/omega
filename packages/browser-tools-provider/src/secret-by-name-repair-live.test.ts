import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ToolRegistry, type ToolExecutionContext } from "@omega/core";

import { REGRESSION_CHROMIUM } from "../test/browser-regression-live-fixture.js";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  createBrowserToolsForProvider,
  type BrowserConsequentialRequest,
  type OmegaBrowserToolsProviderOptions,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";
import { configureSecrets, rememberSecret, resolveSecretValue, scrubSecrets } from "./secret-by-name.js";

/** Made-up value with characters that change under URL, HTML, JSON and form encoding. */
const SECRET = `Pq7&"k+m x9!zR`;
const FIELD_ORIGIN_ERROR = "browser_type_secret was not done: the field is not in the page's top frame on the page's origin; nothing was typed.";

const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let serverA: Server;
let serverB: Server;
let originA = "";
let originB = "";

/** The ways a page can spell one value back, plus form encoding (a space as `+`). */
function spellingsOf(value: string): string[] {
  const html = value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
  const form = encodeURIComponent(value).replace(/%20/gu, "+");
  // HTML serialisation escapes `&`, `<`, `>` in text and `&`, `"` in an attribute value.
  const text = value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
  const attribute = value.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;");
  return [...new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), html, text, attribute, form])];
}

/** Every prefix of 4 or more characters of every spelling. */
function prefixesOf(value: string): string[] {
  return spellingsOf(value).flatMap((spelling) => Array.from({ length: Math.max(0, spelling.length - 3) }, (_, index) => spelling.slice(0, index + 4)));
}

function leaks(text: string, value = SECRET): string | undefined {
  return prefixesOf(value).find((prefix) => text.includes(prefix));
}

const ECHO_SCRIPT = `<script>
  const echo = document.getElementById("echo");
  for (const input of document.querySelectorAll("input.echoes")) input.addEventListener("input", () => {
    echo.textContent = "echo:" + input.value; console.log("typed:" + input.value); document.title = "t:" + input.value;
    const card = document.createElement("div"); card.className = "card"; card.textContent = "card:" + input.value; document.body.append(card);
    const link = document.createElement("a"); link.href = "/p?v=" + encodeURIComponent(input.value); link.textContent = "link:" + input.value; document.body.append(link);
  });
</script>`;

function pageHtml(url: URL): string {
  const kind = url.pathname.replace(/^\//u, "") || "plain";
  if (kind === "titled") return `<!doctype html><title>titled</title><script>document.title = "t:" + new URLSearchParams(location.search).get("v");</script>`;
  if (kind === "frame-spoof") {
    return `<!doctype html><title>frame</title><iframe id="f" src="${originB}/spoof?claim=${encodeURIComponent(originA)}"></iframe>`;
  }
  if (kind === "spoof") {
    const claim = JSON.stringify(url.searchParams.get("claim") ?? "");
    return `<!doctype html><title>spoof</title><script>try { window.origin = ${claim}; } catch (e) {} Object.defineProperty(window, "origin", { value: ${claim} });</script>
      <input id="token" type="text" aria-label="Token">`;
  }
  if (kind === "focus") {
    return `<!doctype html><title>focus</title><input id="token" type="text" aria-label="Token" onfocus="document.getElementById('f').focus()">
      <iframe id="f" src="${originB}/victim"></iframe>`;
  }
  if (kind === "victim") {
    return `<!doctype html><title>victim</title><input id="victim" type="text" aria-label="Victim">
      <script>window.addEventListener("focus", () => document.getElementById("victim").focus());</script>`;
  }
  if (kind === "padded") {
    const filler = `<p>${"x".repeat(Number(url.searchParams.get("pad") ?? "600"))}</p>`;
    return `<!doctype html><title>padded</title><input id="token" class="echoes" type="text" aria-label="Token">${filler}<div id="echo"></div>${ECHO_SCRIPT.replace('document.title = "t:" + input.value;', "")}`;
  }
  return `<!doctype html><title>plain</title><input id="token" class="echoes" type="text" aria-label="Token"><div id="echo"></div>${ECHO_SCRIPT}`;
}

async function listen(server: Server, host: string): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  if (!live) return;
  const make = () => createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(pageHtml(new URL(request.url ?? "/", "http://fixture.invalid")));
  });
  serverA = make();
  serverB = make();
  originA = await listen(serverA, "127.0.0.1");
  originB = (await listen(serverB, "localhost")).replace("127.0.0.1", "localhost");
});

afterAll(async () => {
  if (!live) return;
  await Promise.all([serverA, serverB].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

function makeOptions(extra: Partial<OmegaBrowserToolsProviderOptions> = {}): OmegaBrowserToolsProviderOptions {
  return { headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM }, ...extra } as OmegaBrowserToolsProviderOptions;
}

function makeProvider(extra: Partial<OmegaBrowserToolsProviderOptions> = {}): OmegaPlaywrightBrowserToolsProvider {
  return createOmegaPlaywrightBrowserToolsProvider(makeOptions(extra));
}

const pageOf = (provider: OmegaPlaywrightBrowserToolsProvider): Promise<Page> =>
  (provider as unknown as { getPage(): Promise<Page> }).getPage();

const typeSecret = (provider: OmegaPlaywrightBrowserToolsProvider, input: Record<string, unknown>) =>
  (provider as unknown as { typeSecret(input: unknown): Promise<Record<string, unknown>> }).typeSecret(input);

const forA = ({ origin }: { origin: string }): string | undefined => (origin === originA ? SECRET : undefined);

const refOf = (snapshot: { accessibilitySnapshot?: string }, label: string): string => {
  const ref = new RegExp(`textbox "${label}" \\[ref=([A-Za-z0-9_-]+)\\]`, "u").exec(String(snapshot.accessibilitySnapshot))?.[1];
  expect(ref, String(snapshot.accessibilitySnapshot)).toBeDefined();
  return ref!;
};

maybe("browser_type_secret repair: frame origin and focus", () => {
  it("refuses a cross-origin iframe field whose page script claims the page's origin, and does not ask the resolver", async () => {
    const asked: string[] = [];
    const provider = makeProvider({ secretResolver: (request: { origin: string }) => { asked.push(request.origin); return SECRET; } });
    try {
      await provider.open({ url: `${originA}/frame-spoof` });
      const frame = (await pageOf(provider)).frames().find((candidate) => candidate.url().startsWith(originB));
      expect(frame).toBeDefined();
      expect(await frame!.evaluate(() => window.origin)).toBe(originA); // the page's own script says it is origin A
      const ref = refOf(await provider.snapshot({ action: "snapshot" }), "Token");
      await expect(typeSecret(provider, { name: "site_password", target: { ref } })).rejects.toThrow(FIELD_ORIGIN_ERROR);
      expect(await frame!.locator("#token").inputValue()).toBe("");
      expect(asked).toEqual([]);
    } finally { await provider.close(); }
  }, 60_000);

  it("does not send the text to another origin's field when a focus handler moves focus during the fill", async () => {
    const provider = makeProvider({ secretResolver: forA });
    try {
      await provider.open({ url: `${originA}/focus` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } }).catch(() => undefined);
      const page = await pageOf(provider);
      const victim = page.frames().find((candidate) => candidate.url().startsWith(originB));
      expect(victim).toBeDefined();
      expect(await victim!.locator("#victim").inputValue()).toBe("");
      expect(await page.locator("#token").inputValue()).toBe(SECRET);
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser_type_secret repair: scrub before cut", () => {
  it("shows no prefix of the value in an html preview cut inside it", async () => {
    const provider = makeProvider({ secretResolver: forA });
    try {
      await provider.open({ url: `${originA}/padded?pad=560` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      const whole = await provider.snapshot({ action: "snapshot", includeHtml: true, maxHtmlChars: 20_000 });
      const start = String(whole.htmlPreview).indexOf("<secret:site_password>");
      expect(start, String(whole.htmlPreview).slice(0, 200)).toBeGreaterThan(300);
      const seen: string[] = [];
      for (let limit = Math.max(500, start - 4); limit < start + 40; limit += 1) {
        const cut = await provider.snapshot({ action: "snapshot", includeHtml: true, maxHtmlChars: limit });
        seen.push(String(cut.htmlPreview));
      }
      expect(seen.length).toBeGreaterThan(10);
      for (const preview of seen) expect(leaks(preview), preview.slice(-120)).toBeUndefined();
    } finally { await provider.close(); }
  }, 120_000);

  it("shows no prefix of the value in a console record cut inside it", async () => {
    const provider = makeProvider({ secretResolver: forA, resolveInjectedStorageState: () => undefined });
    try {
      provider.bindSession("session-cut");
      await provider.open({ url: `${originA}/plain` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      const page = await pageOf(provider);
      await page.evaluate((value) => { for (let pad = 490; pad < 512; pad += 1) console.log("a".repeat(pad) + value); }, SECRET);
      await page.evaluate((value) => console.log(" ".repeat(3) + "b".repeat(480) + value.split(" ").join("   ")), SECRET);
      const evidence = await provider.captureNativeEvidence();
      const text = evidence.console.records.map((record) => record.text);
      expect(text.length).toBeGreaterThan(20);
      for (const line of text) expect(leaks(line), line.slice(-80)).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);

  it("shows no prefix of the value in a pending dialog message cut inside it", async () => {
    const provider = makeProvider({ secretResolver: forA });
    try {
      await provider.open({ url: `${originA}/plain` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      const page = await pageOf(provider);
      await page.evaluate((value) => { setTimeout(() => alert("d".repeat(1_996) + value), 0); }, SECRET);
      await expect.poll(async () => (await provider.snapshot({ action: "snapshot" }) as { dialog?: unknown }).dialog !== undefined, { timeout: 10_000 }).toBe(true);
      const pending = await provider.snapshot({ action: "snapshot" }) as { dialog?: { id: string; message: string } };
      expect(pending.dialog?.message.length).toBeGreaterThan(1_900);
      expect(leaks(pending.dialog!.message), pending.dialog!.message.slice(-80)).toBeUndefined();
      await provider.handleDialog({ id: pending.dialog!.id, accept: true });
    } finally { await provider.close(); }
  }, 60_000);

  it("shows no value in an uncut pending dialog message", async () => {
    const provider = makeProvider({ secretResolver: forA });
    try {
      await provider.open({ url: `${originA}/plain` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      const page = await pageOf(provider);
      await page.evaluate((value) => { setTimeout(() => alert("say " + value), 0); }, SECRET);
      await expect.poll(async () => (await provider.snapshot({ action: "snapshot" }) as { dialog?: unknown }).dialog !== undefined, { timeout: 10_000 }).toBe(true);
      const pending = await provider.snapshot({ action: "snapshot" }) as { dialog?: { id: string; message: string } };
      expect(pending.dialog?.message).toBe("say <secret:site_password>");
      await provider.handleDialog({ id: pending.dialog!.id, accept: true });
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser_type_secret repair: a page adopted over CDP", () => {
  it("keeps the value out of the first snapshot after the provider closes and attaches again", async () => {
    const port = await freePort();
    const launched = await chromium.launch({ headless: true, executablePath: REGRESSION_CHROMIUM, args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"] });
    const provider = makeProvider({ cdpEndpoint: `http://127.0.0.1:${port}`, secretResolver: forA });
    try {
      await provider.open({ url: `${originA}/plain` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      await provider.close();
      const snapshot = await provider.snapshot({ action: "snapshot", includeHtml: true });
      const seen = JSON.stringify(snapshot);
      expect(leaks(seen)).toBeUndefined();
      expect(seen).not.toContain(SECRET);
      expect(String(snapshot.textPreview)).toContain("echo:<secret:site_password>");
    } finally {
      await provider.close().catch(() => undefined);
      await launched.close();
    }
  }, 60_000);
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

maybe("browser_type_secret repair: errors and the tab strip", () => {
  it("names browser_type_secret, not browser_type, in a missing, stale or ambiguous field error", async () => {
    const provider = makeProvider({ secretResolver: forA });
    try {
      await provider.open({ url: `${originA}/plain` });
      const missing = await typeSecret(provider, { name: "site_password", target: { label: "No such field" }, timeoutMs: 300 }).catch((error: Error) => error.message);
      const stale = await typeSecret(provider, { name: "site_password", target: { ref: "e999" } }).catch((error: Error) => error.message);
      const ambiguous = await typeSecret(provider, { name: "site_password", target: { selector: "body, input" } }).catch((error: Error) => error.message);
      for (const message of [missing, stale, ambiguous]) {
        expect(String(message)).toContain("browser_type_secret");
        expect(String(message)).not.toMatch(/browser_type(?!_secret)/u);
      }
    } finally { await provider.close(); }
  }, 60_000);

  it("scrubs tab titles handed to a tab-strip subscriber", async () => {
    const provider = makeProvider({ secretResolver: forA });
    const strips: string[] = [];
    try {
      await provider.open({ url: `${originA}/plain` });
      const stop = provider.subscribeTabs((tabs) => { strips.push(JSON.stringify(tabs)); });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      await (await pageOf(provider)).goto(`${originA}/titled?v=${encodeURIComponent(SECRET)}`);
      await expect.poll(() => strips.some((strip) => strip.includes("t:")), { timeout: 10_000 }).toBe(true);
      stop();
      for (const strip of strips) expect(leaks(strip), strip).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser_type_secret repair: through the tool layer", () => {
  it("keeps the value and its spellings out of tool output, errors, requests and evidence", async () => {
    const requests: BrowserConsequentialRequest[] = [];
    const options = makeOptions({
      secretResolver: forA,
      confirmConsequential: (request: BrowserConsequentialRequest) => { requests.push(request); return true; },
    });
    const provider = createOmegaPlaywrightBrowserToolsProvider(options);
    const registry = new ToolRegistry();
    for (const tool of createBrowserToolsForProvider(provider, options)) registry.register(tool);
    const context = { signal: new AbortController().signal } as ToolExecutionContext;
    const run = async (name: string, input: Record<string, unknown>) => registry.execute(name, input as never, context);
    const outputs: unknown[] = [];
    try {
      outputs.push(await run("browser_open", { url: `${originA}/plain` }));
      const typed = await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      outputs.push(typed);
      expect(JSON.stringify(typed)).toContain("<secret:site_password>");
      outputs.push(await run("browser_dom_query", { selector: ".card", fields: [{ name: "text", source: "text" }] }));
      outputs.push(await run("browser_dom_query", { selector: "a", fields: [{ name: "text", source: "text" }, { name: "href", source: "href" }] }));
      outputs.push(await run("browser_links", {}));
      outputs.push(await run("browser_list_tabs", {}));
      outputs.push(await run("browser_snapshot", { includeHtml: true }));
      outputs.push(await run("browser_read_record", { selector: ".card", fields: ["card"], waitMs: 0 }));
      // a call whose error text carries the value in the selector the model sent
      outputs.push(await run("browser_click", { selector: `text=${SECRET}-nothing-here`, timeoutMs: 300 }));
      outputs.push(await run("browser_dom_query", { selector: `[data-x=${JSON.stringify(SECRET)}]`, fields: [{ name: "text", source: "text" }] }));
      const serialised = JSON.stringify({ outputs, requests });
      expect(serialised).toContain("secret:site_password");
      for (const spelling of spellingsOf(SECRET)) expect(serialised).not.toContain(spelling);
      const hit = leaks(serialised);
      expect(hit === undefined ? undefined : serialised.slice(Math.max(0, serialised.indexOf(hit) - 150), serialised.indexOf(hit) + 100)).toBeUndefined();
    } finally {
      await provider.close();
    }
  }, 120_000);
});

describe("secret scrub of a cut value", () => {
  const owner = {};
  configureSecrets(owner, { secretResolver: () => undefined });
  rememberSecret(owner, "site_password", SECRET);

  it("masks a prefix of 4 or more characters that a truncation marker or an ellipsis follows", () => {
    expect(scrubSecrets(owner, "before Pq7&\"k...")).toBe("before <secret:site_password>...");
    expect(scrubSecrets(owner, "before Pq7&\"k+m\n[omega truncated 4000 chars]")).toBe("before <secret:site_password>\n[omega truncated 4000 chars]");
    expect(scrubSecrets(owner, "before Pq7&amp;&quot;k…")).toBe("before <secret:site_password>…");
    expect(scrubSecrets(owner, "before Pq7%26%22k...")).toBe("before <secret:site_password>...");
  });

  it("leaves a prefix shorter than 4 characters, and a prefix not followed by a cut, alone", () => {
    expect(scrubSecrets(owner, "Pq7...")).toBe("Pq7...");
    expect(scrubSecrets(owner, "Pq7&\"k is a word")).toBe("Pq7&\"k is a word");
  });

  it("refuses a resolved value shorter than 4 characters without typing or remembering it", async () => {
    const short = {};
    configureSecrets(short, { secretResolver: () => "abc" });
    await expect(resolveSecretValue(short, "pin", "http://a.test")).rejects.toThrow("No secret is available for this name on this origin; nothing was typed.");
    await expect(resolveSecretValue(short, "pin", "http://a.test")).rejects.not.toThrow(/abc/u);
  });
});

maybe("browser_type_secret repair: direct page reads", () => {
  it("scrubs pageText and pageTitle", async () => {
    const provider = makeProvider({ secretResolver: forA });
    try {
      await provider.open({ url: `${originA}/plain` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      expect(await provider.pageText()).toContain("echo:<secret:site_password>");
      expect(leaks(await provider.pageText())).toBeUndefined();
      expect(leaks(await provider.pageTitle())).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);
});
