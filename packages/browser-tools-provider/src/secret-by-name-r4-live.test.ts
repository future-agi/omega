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
import { aggregateBrowserTable, type BrowserTableAggregateSnapshot } from "./table-aggregate.js";

/** Made-up values: no real credential, and characters that change under URL, HTML and form encoding. */
const SECRET = `Pq7&"k+m x9!zR`;
/** Made-up value whose URL-parser spelling (`|` raw, space and `"` encoded) matches none of the other spellings. */
const PARSER_SECRET = `Zx|3 "wQ9 Lm|8`;
const OTHER_SECRET = `Wv2&"j+n y4!tS`;

const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let server: Server;
let originA = "";
let originB = "";

/** Every prefix of 4 characters or more of a text: a cut left behind by a partial mask shows up as one of these. */
const prefixLeak = (text: string, value: string): string | undefined =>
  Array.from({ length: Math.max(0, value.length - 3) }, (_, index) => value.slice(0, index + 4)).find((prefix) => text.includes(prefix));
const windowLeak = (text: string, value: string): string | undefined =>
  Array.from({ length: Math.max(0, value.length - 4) }, (_, index) => value.slice(index, index + 5)).find((window) => text.includes(window));

const ECHO = `<script>
  const input = document.getElementById("token");
  input.addEventListener("input", () => {
    const link = document.getElementById("echo-link");
    if (link) link.textContent = "p".repeat(110) + input.value;
    const cut = document.getElementById("cut");
    if (cut) cut.textContent = "c".repeat(Number(cut.dataset.pad)) + input.value;
  });
</script>`;

function pageHtml(url: URL): string {
  const kind = url.pathname.replace(/^\//u, "") || "plain";
  if (kind === "fieldset") {
    return `<!doctype html><title>fieldset</title><fieldset disabled><input id="token" type="text" aria-label="Token"></fieldset>`;
  }
  if (kind === "xform") {
    return `<!doctype html><title>xform</title><form method="post" action="${originB}/landed"><input id="token" type="text" aria-label="Token"></form>`;
  }
  if (kind === "xformaction") {
    return `<!doctype html><title>xformaction</title><form method="post" action="/landed"><input id="token" type="text" aria-label="Token"><button type="submit" formaction="${originB}/landed">Go</button></form>`;
  }
  if (kind === "xformattr") {
    return `<!doctype html><title>xformattr</title><form id="f" method="post" action="/landed"><input id="token" type="text" aria-label="Token"></form><button form="f" formaction="${originB}/landed">Go</button>`;
  }
  if (kind === "sform") {
    return `<!doctype html><title>sform</title><form method="post" action="/landed"><input id="token" type="text" aria-label="Token"></form>`;
  }
  if (kind === "number") return `<!doctype html><title>number</title><input id="token" type="number" aria-label="Code">`;
  if (kind === "frames") {
    return `<!doctype html><title>frames</title><input id="token" type="text" aria-label="Token"><iframe id="f" src="${originB}/plain"></iframe>`;
  }
  if (kind === "links") {
    return `<!doctype html><title>links</title><input id="token" type="text" aria-label="Token"><a id="echo-link" href="/plain">x</a>${ECHO}`;
  }
  if (kind === "dom999") {
    // The pad puts the value's space after character 999 of the collected text.
    return `<!doctype html><title>dom</title><input id="token" type="text" aria-label="Token"><p id="cut" class="cut" data-pad="${url.searchParams.get("pad") ?? "0"}"></p>${ECHO}`;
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
  const port = (server.address() as AddressInfo).port;
  originA = `http://127.0.0.1:${port}`;
  originB = `http://localhost:${port}`;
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

/** A provider plus the tool layer over it, the way a host sees the tools. `media` collects what the tool layer emits. */
function withTools(extra: Partial<OmegaBrowserToolsProviderOptions> = {}, value: string = SECRET) {
  const options = makeOptions({ secretResolver: () => value, ...extra });
  const provider = createOmegaPlaywrightBrowserToolsProvider(options);
  const registry = new ToolRegistry();
  for (const tool of createBrowserToolsForProvider(provider, options)) registry.register(tool);
  const media: Array<{ type: string; text?: string; data?: string }[]> = [];
  const context = { signal: new AbortController().signal, emitMedia: (parts: Array<{ type: string; text?: string; data?: string }>) => { media.push(parts); return { accepted: true }; } } as unknown as ToolExecutionContext;
  const run = async (name: string, input: Record<string, unknown>) => registry.execute(name, input as never, context) as Promise<Record<string, unknown>>;
  /** Calls the tool definition itself, so the media sink above is the one the tool sees. */
  const tools = createBrowserToolsForProvider(provider, options);
  const runDirect = async (name: string, input: Record<string, unknown>) =>
    tools.find((tool) => tool.name === name)!.execute(input as never, context) as Promise<Record<string, unknown>>;
  return { provider, run, runDirect, media };
}

const SECRET_FILL_KIND = "secret-fill";

maybe("browser secrets r4: a secret fill on an origin the injection screen holds asks first", () => {
  it("a credential_prompt hold asks a secret-fill question, and without an approver nothing is typed and no value is resolved", async () => {
    const resolved: string[] = [];
    const { provider } = withTools({ secretResolver: () => { resolved.push("asked"); return SECRET; } });
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      const error = await typeSecret(provider, { name: "site_password", target: { label: "Token" } }).then(() => "no error", (failure: Error) => failure.message);
      expect(error).toMatch(/browser_type_secret/u);
      expect(error).toMatch(/no approver is configured; nothing was done/u);
      expect(resolved).toEqual([]);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("the question has its own kind, shows the origin and the name, and never the value", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const { provider } = withTools({ confirmConsequential: (request: BrowserConsequentialRequest) => { asked.push(request); return true; } });
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      expect(asked).toHaveLength(1);
      expect(asked[0]?.tool).toBe("browser_type_secret");
      expect(asked[0]?.kinds).toEqual([SECRET_FILL_KIND]);
      expect(asked[0]?.origin).toBe(originA);
      expect(asked[0]?.reason).toContain("site_password");
      expect(JSON.stringify(asked)).not.toContain(SECRET);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe(SECRET);
    } finally { await provider.close(); }
  }, 60_000);

  it("a page-content approval for the origin does not let a secret fill through", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const resolved: string[] = [];
    const { provider } = withTools({
      secretResolver: () => { resolved.push("asked"); return SECRET; },
      // The host answers the page-content question and refuses every other kind.
      confirmPageContent: (request: BrowserConsequentialRequest) => { asked.push(request); return request.kinds.includes("page-content"); },
    });
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originA, classes: ["instruction_override"] }]);
      await provider.click({ selector: "#token" }); // the page-content question is asked and approved here
      expect(asked.map((request) => request.kinds)).toEqual([["page-content"]]);
      const error = await typeSecret(provider, { name: "site_password", target: { label: "Token" } }).then(() => "no error", (failure: Error) => failure.message);
      expect(error).toMatch(/not approved/u);
      expect(asked.map((request) => request.kinds)).toEqual([["page-content"], [SECRET_FILL_KIND]]);
      expect(resolved).toEqual([]);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("a secret-fill approval does not release the page-content hold", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const { provider } = withTools({ confirmPageContent: (request: BrowserConsequentialRequest) => { asked.push(request); return true; } });
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originA, classes: ["instruction_override"] }]);
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      expect(asked.map((request) => request.kinds)).toEqual([[SECRET_FILL_KIND]]);
      await provider.click({ selector: "#token" });
      expect(asked.map((request) => request.kinds)).toEqual([[SECRET_FILL_KIND], ["page-content"]]);
    } finally { await provider.close(); }
  }, 60_000);

  it("a held iframe inside an unheld page asks", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const { provider } = withTools({ confirmConsequential: (request: BrowserConsequentialRequest) => { asked.push(request); return false; } });
    try {
      await provider.open({ url: `${originA}/frames` });
      await (await pageOf(provider)).waitForSelector("#f");
      provider.restoreContentHolds([{ origin: originB, classes: ["credential_prompt"] }]);
      const error = await typeSecret(provider, { name: "site_password", target: { label: "Token" } }).then(() => "no error", (failure: Error) => failure.message);
      expect(error).toMatch(/not approved/u);
      expect(asked.map((request) => request.kinds)).toEqual([[SECRET_FILL_KIND]]);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("a second fill on the same held origin asks again", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const { provider } = withTools({ confirmConsequential: (request: BrowserConsequentialRequest) => { asked.push(request); return true; } });
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      expect(asked).toHaveLength(2);
    } finally { await provider.close(); }
  }, 60_000);

  it("an origin with no hold asks nothing", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const { provider } = withTools({ confirmConsequential: (request: BrowserConsequentialRequest) => { asked.push(request); return true; } });
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originB, classes: ["credential_prompt"] }]);
      await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      expect(asked).toEqual([]);
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser secrets r4: scrub gaps", () => {
  it("P2-1: a URL a page script sets with the URL-parser spelling shows no part of the value in the snapshot url or the tab list", async () => {
    const { provider, run } = withTools({}, PARSER_SECRET);
    try {
      await run("browser_open", { url: `${originA}/plain` });
      await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      const page = await pageOf(provider);
      await page.evaluate((value) => { history.replaceState(null, "", `?v=${value}#${value}`); }, PARSER_SECRET);
      expect(page.url()).toContain("Zx|3%20%22wQ9"); // the browser really kept `|` raw and encoded the space and the quote
      const seen = JSON.stringify([await run("browser_snapshot", {}), await run("browser_list_tabs", {}), await provider.listTabs()]);
      expect(prefixLeak(seen, "Zx|3%20%22wQ9%20Lm|8")).toBeUndefined();
      expect(windowLeak(seen, PARSER_SECRET)).toBeUndefined();
      expect(seen).not.toContain("Zx|3");
    } finally { await provider.close(); }
  }, 60_000);

  it("P2-2: a link whose text is cut at the label limit inside the echo shows no prefix of the value", async () => {
    const { provider, run } = withTools();
    try {
      await run("browser_open", { url: `${originA}/links` });
      await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      const result = await run("browser_links", {});
      const text = JSON.stringify(result);
      expect(text).toContain("ppppp");
      expect(prefixLeak(text, SECRET)).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);

  it("N2: a dom_query value cut at 999 characters inside the echo shows no prefix of the value", async () => {
    const value = "abcd efgh";
    const { provider, run } = withTools({}, value);
    try {
      // 995 pad characters and the first four of the value make 999; the next space and character pass the limit, so the cut drops the space.
      await run("browser_open", { url: `${originA}/dom999?pad=995` });
      await run("browser_type_secret", { name: "site_password", target: { label: "Token" } });
      const result = await run("browser_dom_query", { selector: ".cut", fields: [{ name: "text", source: "text" }] });
      const rows = (result["content"] as Record<string, unknown>)["rows"] as Array<Record<string, string[]>>;
      const text = rows[0]!["text"]![0]!;
      // Before the fix the value came back 999 characters long and ended in `abcd`, below the guard of 1,000.
      expect(text).toContain("<secret:site_password>");
      expect(prefixLeak(text, value), text.slice(-20)).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);
});

describe("browser secrets r4: cuts with nothing after them (table aggregate)", () => {
  const owner = {};
  configureSecrets(owner, { secretResolver: () => SECRET });
  rememberSecret(owner, "site_password", SECRET);

  const tableSnapshot = (extra: Partial<BrowserTableAggregateSnapshot> & { headers?: string[] }): BrowserTableAggregateSnapshot => ({
    providerId: "test-browser",
    url: "https://example.test/report",
    title: "Report",
    ...(extra.interactiveControls !== undefined ? { interactiveControls: extra.interactiveControls } : {}),
    visibleTables: {
      items: [{ kind: "table", headers: [extra.headers ?? ["Period", "Customer", "Orders"]], rows: [["2025-01", "Alice", "1"]], totalHeaderRows: 1, rowsCaptured: 1, totalRows: 1, rowsTruncated: false }],
    },
  } as unknown as BrowserTableAggregateSnapshot);

  it("period text cut at 120 characters inside the echo shows no prefix of the value", () => {
    const label = `period ${"q".repeat(106)}${SECRET}`;
    const result = aggregateBrowserTable(
      tableSnapshot({ interactiveControls: { items: [{ role: "combobox", label }] } }),
      { groupByColumn: "Customer", valueColumn: "Orders", operation: "sum" },
    );
    const text = JSON.stringify(scrubSecrets(owner, result));
    expect(text).toContain("qqqqq");
    expect(prefixLeak(text, SECRET)).toBeUndefined();
  });

  it("the column diagnostic cut at 2000 characters inside the echo shows no prefix of the value", () => {
    const headers = ["Period", `${"h".repeat(1_978)}${SECRET}`, "Orders"];
    let message = "";
    try {
      aggregateBrowserTable(tableSnapshot({ headers }), { groupByColumn: "Missing", valueColumn: "Orders", operation: "sum" });
    } catch (error) { message = (error as Error).message; }
    expect(message).toContain("available columns");
    const text = String(scrubSecrets(owner, message));
    expect(prefixLeak(text, SECRET)).toBeUndefined();
  });
});

maybe("browser secrets r4: images and labels", () => {
  it("the full-page context image masks the filled field, so two different values give the same image", async () => {
    const images: Record<string, { viewport: string; context: string }> = {};
    for (const [key, value] of [["one", SECRET], ["two", OTHER_SECRET]] as const) {
      const { provider } = withTools({ screenshot: true, screenshotFullPage: true }, value);
      try {
        await provider.open({ url: `${originA}/plain` });
        const result = await typeSecret(provider, { name: "site_password", target: { label: "Token" }, includeScreenshot: true });
        expect(typeof result["screenshotContext"]).toBe("string");
        images[key] = { viewport: String(result["screenshot"]), context: String(result["screenshotContext"]) };
        if (key === "one") {
          // Without the mask the two values would differ: a raw capture of the context shows the field's text.
          const page = await pageOf(provider);
          expect((await page.screenshot({ type: "png", fullPage: true })).toString("base64")).not.toBe(images[key].context);
        }
      } finally { await provider.close(); }
    }
    expect(images["one"]!.viewport).toBe(images["two"]!.viewport);
    expect(images["one"]!.context).toBe(images["two"]!.context);
  }, 90_000);

  it("N6: the screenshot label names the secret action", async () => {
    const { provider, run, runDirect, media } = withTools({ screenshot: true });
    try {
      await run("browser_open", { url: `${originA}/plain` });
      media.length = 0;
      await runDirect("browser_type_secret", { name: "site_password", target: { label: "Token" }, includeScreenshot: true });
      const labels = media.flat().filter((part) => part.type === "text").map((part) => part.text ?? "");
      expect(labels.length).toBeGreaterThan(0);
      for (const label of labels) {
        expect(label).toContain("after type_secret");
        expect(label).not.toContain("browser action");
      }
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser secrets r4: field checks", () => {
  it("N4: a field inside a disabled fieldset is refused before anyone is asked", async () => {
    const asked: string[] = [];
    const { provider } = withTools({
      secretResolver: () => { asked.push("resolver"); return SECRET; },
      confirmConsequential: () => { asked.push("approver"); return true; },
    });
    try {
      await provider.open({ url: `${originA}/fieldset` });
      const error = await typeSecret(provider, { name: "site_password", target: { selector: "#token" } }).then(() => "no error", (failure: Error) => failure.message);
      expect(error).toMatch(/disabled or read-only; nothing was typed/u);
      expect(asked).toEqual([]);
    } finally { await provider.close(); }
  }, 60_000);

  for (const [title, path] of [["a form that posts to another origin", "/xform"], ["a form whose submit control posts to another origin", "/xformaction"], ["a form whose outside control (form=) posts to another origin", "/xformattr"]] as const) {
    it(`Sec P3-5: a field in ${title} is refused before anyone is asked`, async () => {
      const asked: string[] = [];
      const { provider } = withTools({
        secretResolver: () => { asked.push("resolver"); return SECRET; },
        confirmConsequential: () => { asked.push("approver"); return true; },
      });
      try {
        await provider.open({ url: `${originA}${path}` });
        const error = await typeSecret(provider, { name: "site_password", target: { selector: "#token" } }).then(() => "no error", (failure: Error) => failure.message);
        expect(error).toMatch(/posts to another origin; nothing was typed/u);
        expect(asked).toEqual([]);
        expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
      } finally { await provider.close(); }
    }, 60_000);
  }

  it("a field in a form that posts to its own origin is filled", async () => {
    const { provider } = withTools();
    try {
      await provider.open({ url: `${originA}/sform` });
      await typeSecret(provider, { name: "site_password", target: { selector: "#token" } });
      expect(await (await pageOf(provider)).inputValue("#token")).toBe(SECRET);
    } finally { await provider.close(); }
  }, 60_000);

  it("N5: a value a number field cannot hold ends with the fill error and the field stays empty", async () => {
    const { provider } = withTools();
    try {
      await provider.open({ url: `${originA}/number` });
      const error = await typeSecret(provider, { name: "site_password", target: { selector: "#token" } }).then(() => "no error", (failure: Error) => failure.message);
      expect(error).toMatch(/did not finish filling/u);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);
});

describe("browser secrets r4: review follow-ups (unit)", () => {
  it("a value with `#` or `?` does not turn its cut-short URL spelling into a mask for common text", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: () => "a#bcdefgh" });
    rememberSecret(owner, "pw", "a#bcdefgh");
    const scrubbed = scrubSecrets(owner, { action: "x", tabs: ["a tab"], text: "a#bcdefgh" });
    expect(scrubbed).toEqual({ action: "x", tabs: ["a tab"], text: "<secret:pw>" });
  });
});

maybe("browser secrets r4: overflow", () => {
  it("an approval of the overflow question, which ends the overflow mark, does not end the secret-fill question", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const { provider } = withTools({ confirmPageContent: (request: BrowserConsequentialRequest) => { asked.push(request); return request.kinds.includes("page-content-overflow"); } });
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([], { overflow: true });
      await provider.click({ selector: "#token" }); // the overflow question is asked and approved here
      expect(asked.map((request) => request.kinds)).toEqual([["page-content-overflow"]]);
      const error = await typeSecret(provider, { name: "site_password", target: { label: "Token" } }).then(() => "no error", (failure: Error) => failure.message);
      expect(error).toMatch(/not approved/u);
      expect(asked.map((request) => request.kinds)).toEqual([["page-content-overflow"], [SECRET_FILL_KIND]]);
    } finally { await provider.close(); }
  }, 60_000);
});

describe("browser secrets r4: the context image is not text-scrubbed", () => {
  it("N3: a top-level screenshotContext string is left as it is, while other strings are scrubbed", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: () => "AAAA" });
    rememberSecret(owner, "short_pin", "AAAA");
    const scrubbed = scrubSecrets(owner, { screenshot: "AAAAB", screenshotContext: "BAAAAC", textPreview: "pin AAAA" });
    expect(scrubbed.screenshot).toBe("AAAAB");
    expect(scrubbed.screenshotContext).toBe("BAAAAC");
    expect(scrubbed.textPreview).toBe("pin <secret:short_pin>");
  });
});
