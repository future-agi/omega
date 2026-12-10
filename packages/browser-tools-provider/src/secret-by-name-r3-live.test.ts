import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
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
import { rememberSecret, scrubSecrets, configureSecrets } from "./secret-by-name.js";
import { totpCode } from "./secret-totp.js";

/** Made-up value with characters that change under URL, HTML, JSON and form encoding, including `!`. */
const SECRET = `Pq7&"k+m x9!zR`;
/** RFC 6238 test seed (the ASCII digits 1 to 0, base32). */
const RFC_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const FIXED_MS = 59_000;

const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let server: Server;
let origin = "";

/** Every window of 5 characters of the raw value: a tail left behind by a partial redaction shows up as one of these. */
function windowsOf(value: string): string[] {
  return Array.from({ length: value.length - 4 }, (_, index) => value.slice(index, index + 5));
}
const tailLeak = (text: string): string | undefined => windowsOf(SECRET).find((window) => text.includes(window));

/** Spellings a page or browser can send back, including the `URLSearchParams` form (which also encodes `! ' ( ) ~`). */
function spellingsOf(value: string): string[] {
  const html = value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&#39;");
  const form = new URLSearchParams({ v: value }).toString().slice(2);
  return [...new Set([value, encodeURIComponent(value), form, JSON.stringify(value).slice(1, -1), html])];
}
const prefixesOf = (value: string): string[] =>
  spellingsOf(value).flatMap((spelling) => Array.from({ length: Math.max(0, spelling.length - 3) }, (_, index) => spelling.slice(0, index + 4)));
const leaks = (text: string): string | undefined => prefixesOf(SECRET).find((prefix) => text.includes(prefix));

const ECHO = `<script>
  const input = document.getElementById("token");
  input.addEventListener("input", () => {
    document.getElementById("shot").textContent = "echo:" + input.value;
    document.getElementById("cut").textContent = "c".repeat(990) + input.value;
    document.getElementById("long").textContent = "r".repeat(990) + input.value;
  });
</script>`;

function pageHtml(url: URL): string {
  const kind = url.pathname.replace(/^\//u, "") || "plain";
  if (kind === "record") {
    return `<!doctype html><title>record</title><input id="token" type="text" aria-label="Token">
      <div class="card">card</div>
      <dl><dt>screenshot</dt><dd id="shot"></dd><dt>long</dt><dd id="long"></dd></dl><p id="cut" class="cut"></p>${ECHO}`;
  }
  if (kind === "form") {
    return `<!doctype html><title>form</title><form method="get" action="/landed"><input id="token" name="v" type="text" aria-label="Token"><input id="go" type="submit" value="Go"></form>`;
  }
  if (kind === "landed") return `<!doctype html><title>landed</title><p>landed</p>`;
  if (kind === "kinds") {
    return `<!doctype html><title>kinds</title>
      <input id="num" type="number" aria-label="Code">
      <textarea id="area" aria-label="Notes"></textarea>
      <div id="editor" contenteditable="true" role="textbox" aria-label="Editor"></div>
      <input id="hidden-visibility" type="text" style="visibility:hidden" aria-label="Hidden one">
      <input id="hidden-opacity" type="text" style="opacity:0" aria-label="Hidden two">
      <div style="opacity:0"><input id="hidden-parent" type="text" aria-label="Hidden three"></div>
      <input id="disabled" type="text" disabled aria-label="Disabled one">
      <input id="readonly" type="text" readonly aria-label="Read only one">`;
  }
  if (kind === "same-frame") return `<!doctype html><title>frame</title><iframe id="f" src="/plain"></iframe>`;
  if (kind === "shadow") {
    return `<!doctype html><title>shadow</title><div id="host"></div><div id="log"></div><script>
      const host = document.getElementById("host");
      const root = host.attachShadow({ mode: "open" });
      root.innerHTML = '<input id="token" type="text" aria-label="Token">';
      const field = root.getElementById("token");
      // React-style value tracker: an instance property that records what was set through it.
      const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      let tracked = "";
      Object.defineProperty(field, "value", { configurable: true, get() { return proto.get.call(this); }, set(next) { tracked = String(next); proto.set.call(this, next); } });
      window.heard = []; window.changed = [];
      host.addEventListener("input", (event) => window.heard.push(event.type));
      field.addEventListener("input", () => { if (tracked !== field.value) { window.changed.push(field.value); tracked = field.value; } });
    </script>`;
  }
  return `<!doctype html><title>plain</title><input id="token" type="text" aria-label="Token"><div id="echo"></div>`;
}

beforeAll(async () => {
  if (!live) return;
  server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(pageHtml(new URL(request.url ?? "/", "http://fixture.invalid")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (!live) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function makeOptions(extra: Partial<OmegaBrowserToolsProviderOptions> = {}): OmegaBrowserToolsProviderOptions {
  return { headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM }, ...extra } as OmegaBrowserToolsProviderOptions;
}
const pageOf = (provider: OmegaPlaywrightBrowserToolsProvider): Promise<Page> =>
  (provider as unknown as { getPage(): Promise<Page> }).getPage();
const typeSecret = (provider: OmegaPlaywrightBrowserToolsProvider, input: Record<string, unknown>) =>
  (provider as unknown as { typeSecret(input: unknown): Promise<Record<string, unknown>> }).typeSecret(input);
const resolveSecret = (): string => SECRET;

/** A provider plus the tool layer over it, the way a host sees the tools. */
function withTools(extra: Partial<OmegaBrowserToolsProviderOptions> = {}) {
  const options = makeOptions({ secretResolver: resolveSecret, ...extra });
  const provider = createOmegaPlaywrightBrowserToolsProvider(options);
  const registry = new ToolRegistry();
  for (const tool of createBrowserToolsForProvider(provider, options)) registry.register(tool);
  const context = { signal: new AbortController().signal } as ToolExecutionContext;
  const run = async (name: string, input: Record<string, unknown>) => registry.execute(name, input as never, context) as Promise<Record<string, unknown>>;
  return { provider, run };
}

maybe("browser secrets r3: scrub gaps", () => {
  it("P2-a: a read_record field the model named `screenshot` returns the marker, not the echo", async () => {
    const { provider, run } = withTools();
    try {
      await run("browser_open", { url: `${origin}/record` });
      await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      const record = await run("browser_read_record", { selector: ".card", fields: ["screenshot"], waitMs: 0 });
      const text = JSON.stringify(record["content"]);
      expect(text).toContain("<secret:site_password>");
      expect(text).not.toContain(SECRET);
      expect(leaks(text)).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);

  it("P2-b: a dom_query value cut inside the echo shows no prefix of it", async () => {
    const { provider, run } = withTools();
    try {
      await run("browser_open", { url: `${origin}/record` });
      await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      const result = await run("browser_dom_query", { selector: ".cut", fields: [{ name: "text", source: "text" }] });
      const rows = (result["content"] as Record<string, unknown>)["rows"] as Array<Record<string, string[]>>;
      const value = rows[0]!["text"]![0]!;
      expect(value.length).toBeGreaterThanOrEqual(1_000);
      expect(leaks(value), value.slice(-30)).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);

  it("P2-b: a read_record value cut inside the echo shows no prefix of it", async () => {
    const { provider, run } = withTools();
    try {
      await run("browser_open", { url: `${origin}/record` });
      await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      const record = await run("browser_read_record", { selector: ".card", fields: ["long"], waitMs: 0 });
      const value = String(((record["content"] as Record<string, unknown>)["fields"] as Record<string, string | null>)["long"]);
      expect(value.length).toBeGreaterThanOrEqual(1_000);
      expect(leaks(value), value.slice(-30)).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);

  it("P2-c: console text with a space or a quote inside the value leaves no tail", async () => {
    const { provider } = withTools();
    try {
      provider.bindSession("session-console");
      await provider.open({ url: `${origin}/plain` });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      const page = await pageOf(provider);
      await page.evaluate((value) => {
        console.log("password=" + value);
        console.log(JSON.stringify({ password: value }).replace(/\\"/gu, '"'));
        console.log("token: " + value + " end");
      }, SECRET);
      const evidence = await provider.captureNativeEvidence();
      const lines = evidence.console.records.map((record) => record.text);
      expect(lines.length).toBeGreaterThanOrEqual(3);
      for (const line of lines) expect(tailLeak(line), line).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);

  it("P2-d: a GET form that sends the value with `!` encoded leaves it out of the snapshot url and the tab list", async () => {
    const { provider, run } = withTools();
    try {
      await run("browser_open", { url: `${origin}/form` });
      await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      const page = await pageOf(provider);
      await Promise.all([page.waitForURL(/\/landed\?/u), page.click("#go")]);
      expect(page.url()).toContain("x9%21zR"); // the browser really sent the `URLSearchParams` spelling
      const seen = JSON.stringify([await run("browser_snapshot", {}), await run("browser_list_tabs", {}), await provider.listTabs()]);
      expect(seen).not.toContain("x9%21zR");
      expect(leaks(seen)).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);

  it("a name the model chose for a field does not exempt that field from the scrub (unit)", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: resolveSecret });
    rememberSecret(owner, "site_password", SECRET);
    const scrubbed = scrubSecrets(owner, { fields: { screenshot: `echo:${SECRET}` }, rows: [{ screenshot: SECRET }] });
    expect(scrubbed.fields.screenshot).toBe("echo:<secret:site_password>");
    expect(scrubbed.rows[0]!.screenshot).toBe("<secret:site_password>");
    expect(scrubSecrets(owner, { screenshot: "data:image/png;base64,AAAA" })).toEqual({ screenshot: "data:image/png;base64,AAAA" });
  });
});

maybe("browser secrets r3: the field is checked before anyone is asked", () => {
  const refusals: Array<[string, string, RegExp]> = [
    ["a field hidden by visibility", "#hidden-visibility", /matched no elements/u],
    ["a field hidden by opacity", "#hidden-opacity", /field is hidden; nothing was typed/u],
    ["a field under an ancestor with opacity 0", "#hidden-parent", /field is hidden; nothing was typed/u],
    ["a disabled field", "#disabled", /disabled or read-only; nothing was typed/u],
    ["a read-only field", "#readonly", /disabled or read-only; nothing was typed/u],
  ];
  for (const [title, selector, message] of refusals) {
    it(`refuses ${title} before the approver and the resolver, with its own error`, async () => {
      const asked: string[] = [];
      const approvals: BrowserConsequentialRequest[] = [];
      const { provider } = withTools({
        secretResolver: () => { asked.push("resolver"); return SECRET; },
        confirmConsequential: (request: BrowserConsequentialRequest) => { approvals.push(request); return true; },
      });
      try {
        await provider.open({ url: `${origin}/kinds` });
        const error = await typeSecret(provider, { name: "site_password", target: { selector } }).then(() => "no error", (failure: Error) => failure.message);
        expect(error).toMatch(message);
        expect(error).not.toContain("did not finish filling");
        expect(asked).toEqual([]);
        expect(approvals).toEqual([]);
      } finally { await provider.close(); }
    }, 60_000);
  }

  it("fills a _totp code into a type=number input", async () => {
    const { provider } = withTools({ secretResolver: () => RFC_SEED, secretClock: () => FIXED_MS });
    try {
      await provider.open({ url: `${origin}/kinds` });
      await typeSecret(provider, { name: "site_totp", target: { selector: "#num" } });
      expect(await (await pageOf(provider)).inputValue("#num")).toBe(totpCode(RFC_SEED, { atMs: FIXED_MS }));
    } finally { await provider.close(); }
  }, 60_000);

  it("fills a textarea", async () => {
    const { provider } = withTools();
    try {
      await provider.open({ url: `${origin}/kinds` });
      await typeSecret(provider, { name: "site_password", target: { selector: "#area" } });
      expect(await (await pageOf(provider)).inputValue("#area")).toBe(SECRET);
    } finally { await provider.close(); }
  }, 60_000);

  it("fills a contenteditable element", async () => {
    const { provider } = withTools();
    try {
      await provider.open({ url: `${origin}/kinds` });
      await typeSecret(provider, { name: "site_password", target: { selector: "#editor" } });
      expect(await (await pageOf(provider)).textContent("#editor")).toBe(SECRET);
    } finally { await provider.close(); }
  }, 60_000);

  it("names the top frame, not the origin, when a same-origin iframe holds the field", async () => {
    const { provider } = withTools();
    try {
      await provider.open({ url: `${origin}/same-frame` });
      const snapshot = await provider.snapshot({ action: "snapshot" });
      const ref = /textbox "Token" \[ref=([A-Za-z0-9_-]+)\]/u.exec(String(snapshot.accessibilitySnapshot))?.[1];
      expect(ref, String(snapshot.accessibilitySnapshot)).toBeDefined();
      const error = await typeSecret(provider, { name: "site_password", target: { ref } }).then(() => "no error", (failure: Error) => failure.message);
      expect(error).toContain("top frame");
    } finally { await provider.close(); }
  }, 60_000);

  it("dispatches a composed input event and a change a value tracker sees, on a field in an open shadow root", async () => {
    const { provider } = withTools();
    try {
      await provider.open({ url: `${origin}/shadow` });
      await typeSecret(provider, { name: "site_password", target: { selector: "#token" } });
      const page = await pageOf(provider);
      expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toContain("input");
      expect(await page.evaluate(() => (window as unknown as { changed: string[] }).changed)).toEqual([SECRET]);
    } finally { await provider.close(); }
  }, 60_000);
});

describe("secret memory of a long session", () => {
  it("keeps a static value while twelve codes of one name come and go", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: resolveSecret });
    rememberSecret(owner, "site_password", SECRET);
    for (let step = 0; step < 12; step += 1) rememberSecret(owner, "site_totp", String(100_000 + step));
    const scrubbed = scrubSecrets(owner, `${SECRET} ${100_000} ${100_011} ${100_008}`);
    expect(scrubbed).toBe("<secret:site_password> 100000 <secret:site_totp> <secret:site_totp>");
  });

  it("masks the form spelling a browser sends for `! ' ( ) ~` (unit)", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: resolveSecret });
    const value = "Ab!'()~x yz1";
    rememberSecret(owner, "site_password", value);
    const sent = new URLSearchParams({ v: value }).toString();
    expect(scrubSecrets(owner, `/landed?${sent}`)).toBe("/landed?v=<secret:site_password>");
  });

  it("masks lower-case percent hex and a partly encoded address (unit)", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: resolveSecret });
    rememberSecret(owner, "site_password", "pass word/1x+yz");
    expect(scrubSecrets(owner, "https://h/?q=pass%20word/1x+yz")).toBe("https://h/?q=<secret:site_password>");
    expect(scrubSecrets(owner, "https://h/?q=pass%20word%2f1x%2byz")).toBe("https://h/?q=<secret:site_password>");
  });
});
