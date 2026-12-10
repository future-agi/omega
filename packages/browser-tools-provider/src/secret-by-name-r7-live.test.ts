import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ToolExecutionContext } from "@omega/core";

import { REGRESSION_CHROMIUM } from "../test/browser-regression-live-fixture.js";
import {
  createOmegaPlaywrightBrowserToolsProvider,
  createBrowserToolsForProvider,
  type BrowserConsequentialRequest,
  type OmegaBrowserToolsProviderOptions,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";
import { rememberSecret } from "./secret-by-name.js";
import { leakOf } from "./secret-oracle.test-support.js";

/** Made-up values: no real credential. */
const SECRET = "Qw7mk9zpLr4";
const ADDRESS_VALUES = ["xx%FF yyyy", "a'bcd#efgh", "ab%9C'cdef"];

const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let server: Server;
let origin = "";

const FIELD = `<input id="token" type="text" aria-label="Token">`;

function pageHtml(url: URL): string {
  const kind = url.pathname.replace(/^\//u, "") || "plain";
  if (kind === "pwform") {
    return `<!doctype html><title>pwform</title><form method="post" action="/landed"><input id="user" type="text" aria-label="User"><input id="token" type="password" aria-label="Token"></form>`;
  }
  if (kind === "links") {
    const links = Array.from({ length: 50 }, (_unused, index) => `<li><a href="/links/a%20b/c%C3%A9/${index}?q=x+y&amp;r=${index}%2F${index}#frag-${index}">Item ${index}</a></li>`).join("");
    return `<!doctype html><title>links</title><ul>${links}</ul>`;
  }
  return `<!doctype html><title>plain</title>${FIELD}<button id="go" type="button">Open</button>`;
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
const context = { signal: new AbortController().signal } as unknown as ToolExecutionContext;

/** Every object in a result that has a string `url`, with its `title` when it has one: the tab entries and the snapshot itself. */
function entriesWithUrl(node: unknown, out: Array<{ url: string; title?: string }> = []): Array<{ url: string; title?: string }> {
  if (Array.isArray(node)) { for (const item of node) entriesWithUrl(item, out); return out; }
  if (node !== null && typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (typeof record["url"] === "string") out.push({ url: record["url"], ...(typeof record["title"] === "string" ? { title: record["title"] } : {}) });
    for (const value of Object.values(record)) entriesWithUrl(value, out);
  }
  return out;
}

maybe("browser secrets r7: a page writes a value into its address", () => {
  it("the snapshot url and the tab list carry no decodable value", async () => {
    const options = makeOptions({ secretResolver: () => SECRET });
    const provider = createOmegaPlaywrightBrowserToolsProvider(options);
    const tools = createBrowserToolsForProvider(provider, options);
    const call = async (name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      tools.find((tool) => tool.name === name)!.execute(input as never, context) as Promise<Record<string, unknown>>;
    try {
      await call("browser_open", { url: `${origin}/plain` });
      for (const value of ADDRESS_VALUES) rememberSecret(provider, "address_value", value);
      const page = await pageOf(provider);
      for (const value of ADDRESS_VALUES) {
        // The page writes the value into its address and into its title, as an echo page does.
        await page.evaluate((text) => { history.replaceState(null, "", `/plain?v=${text}`); document.title = location.href; }, value);
        const snapshot = await call("browser_snapshot", {});
        const tabs = await call("browser_list_tabs", {});
        expect(snapshot["url"]).toContain("<secret:address_value>");
        for (const text of [String(snapshot["url"]), JSON.stringify(tabs)]) expect(leakOf(text, value), `${value} in ${text}`).toBeUndefined();
        const tabEntries = entriesWithUrl(tabs);
        expect(tabEntries.length).toBeGreaterThan(0);
        for (const entry of tabEntries) {
          // The tab list drops the query from a url, so only the title carries the marker.
          expect(leakOf(entry.url, value)).toBeUndefined();
          if (entry.title !== undefined) { expect(entry.title).toContain("<secret:address_value>"); expect(leakOf(entry.title, value)).toBeUndefined(); }
        }
      }
    } finally { await provider.close(); }
  }, 90_000);

  it("a page of 50 plain links reads the same with a remembered secret that is not in them", async () => {
    // Two providers read the same page once each (a second read by one provider adds a progress guard), one with a remembered secret.
    const read = async (remember: boolean): Promise<string> => {
      const options = makeOptions({ secretResolver: () => SECRET });
      const provider = createOmegaPlaywrightBrowserToolsProvider(options);
      const tools = createBrowserToolsForProvider(provider, options);
      const call = async (name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
        tools.find((tool) => tool.name === name)!.execute(input as never, context) as Promise<Record<string, unknown>>;
      try {
        await call("browser_open", { url: `${origin}/links` });
        if (remember) rememberSecret(provider, "unrelated", "Zq9-unrelated-value");
        return JSON.stringify(await call("browser_snapshot", {}));
      } finally { await provider.close(); }
    };
    const without = await read(false);
    const withSecret = await read(true);
    expect(without).toContain("%C3%A9");
    expect(withSecret).toBe(without);
  }, 90_000);
});

/** What a fill may do, written from the rules: the consequential part needs `confirmConsequential`, and on a held origin `confirmPageContent` too when set; a held fill that is not consequential needs `confirmPageContent`, or `confirmConsequential` without it. */
interface Setup { readonly label: string; readonly pageContent?: boolean; readonly consequential?: boolean; readonly consequentialApproval?: false }
const SETUPS: readonly Setup[] = [
  { label: "only confirmPageContent (true)", pageContent: true },
  { label: "only confirmPageContent (false)", pageContent: false },
  { label: "only confirmConsequential (true)", consequential: true },
  { label: "only confirmConsequential (false)", consequential: false },
  { label: "both, consequential true and page-content false", consequential: true, pageContent: false },
  { label: "both, consequential false and page-content true", consequential: false, pageContent: true },
  { label: "both true", consequential: true, pageContent: true },
  { label: "consequentialApproval false with only confirmPageContent (true)", consequentialApproval: false, pageContent: true },
  { label: "consequentialApproval false with only confirmConsequential (true)", consequentialApproval: false, consequential: true },
  { label: "consequentialApproval false, no approver", consequentialApproval: false },
  { label: "no approver" },
];

function allowed(setup: Setup, held: boolean, consequentialFill: boolean): boolean {
  const checksConsequential = setup.consequentialApproval !== false;
  if (checksConsequential && consequentialFill) {
    if (setup.consequential !== true) return false;
    return !held || setup.pageContent === undefined || setup.pageContent === true;
  }
  if (!held) return true;
  const approver = setup.pageContent ?? setup.consequential;
  return approver === true;
}

type HeldKind = "unheld" | "blocking" | "overflow";

async function attempt(setup: Setup, heldKind: HeldKind, consequentialFill: boolean): Promise<{ filled: boolean; resolved: number; error: string | undefined }> {
  let resolved = 0;
  const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
    secretResolver: () => { resolved += 1; return SECRET; },
    ...(setup.pageContent !== undefined ? { confirmPageContent: (_request: BrowserConsequentialRequest) => setup.pageContent as boolean } : {}),
    ...(setup.consequential !== undefined ? { confirmConsequential: (_request: BrowserConsequentialRequest) => setup.consequential as boolean } : {}),
    ...(setup.consequentialApproval === false ? { consequentialApproval: false } : {}),
  }));
  try {
    await provider.open({ url: `${origin}/${consequentialFill ? "pwform" : "plain"}` });
    if (heldKind === "blocking") provider.restoreContentHolds([{ origin, classes: ["instruction_override"] }]);
    if (heldKind === "overflow") provider.restoreContentHolds([], { secretOverflow: true } as never);
    let error: string | undefined;
    try { await typeSecret(provider, { name: "site_login", target: { label: "Token" } }); } catch (reason) { error = (reason as Error).message; }
    return { filled: (await (await pageOf(provider)).inputValue("#token")) === SECRET, resolved, error };
  } finally { await provider.close(); }
}

const REFUSED = /was not approved|no approver is configured/u;

maybe("browser secrets r7: the approver matrix on a held and an unheld origin", () => {
  for (const heldKind of ["blocking", "overflow"] as const) {
    for (const consequentialFill of [true, false]) {
      for (const setup of SETUPS) {
        it(`${heldKind} hold, ${consequentialFill ? "a consequential fill (/pwform)" : "a fill that is not consequential (/plain)"} with ${setup.label}: held and unheld follow the rules, and held is never weaker`, async () => {
          const held = await attempt(setup, heldKind, consequentialFill);
          const unheld = await attempt(setup, "unheld", consequentialFill);
          expect(unheld.filled, "unheld origin").toBe(allowed(setup, false, consequentialFill));
          expect(held.filled, "held origin").toBe(allowed(setup, true, consequentialFill));
          if (held.filled) expect(unheld.filled).toBe(true);
          for (const [label, outcome] of [["held", held], ["unheld", unheld]] as const) {
            if (outcome.filled) continue;
            expect(outcome.error, `${label} refusal reason`).toMatch(REFUSED);
            expect(outcome.resolved, `${label}: the resolver is not called for a refused fill`).toBe(0);
          }
        }, 120_000);
      }
    }
  }

  it("a held origin, confirmConsequential true and confirmPageContent false: a /pwform fill is refused, the field is empty, the resolver is not called", async () => {
    const resolved: string[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => { resolved.push("resolver"); return SECRET; },
      confirmConsequential: () => true,
      confirmPageContent: () => false,
    }));
    try {
      await provider.open({ url: `${origin}/pwform` });
      provider.restoreContentHolds([{ origin, classes: ["credential_prompt"] }]);
      const error = await typeSecret(provider, { name: "site_login", target: { label: "Token" } }).then(() => "no error", (reason: Error) => reason.message);
      expect(error).toMatch(/was not approved/u);
      expect(resolved).toEqual([]);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  for (const hold of ["blocking", "overflow"] as const) {
    it(`both approvers true on a ${hold} hold: one question per approver per fill, and the page-content approval of the fill does not release the hold`, async () => {
      const consequential: BrowserConsequentialRequest[] = [];
      const pageContent: BrowserConsequentialRequest[] = [];
      const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
        secretResolver: () => SECRET,
        confirmConsequential: (request: BrowserConsequentialRequest) => { consequential.push(request); return true; },
        confirmPageContent: (request: BrowserConsequentialRequest) => { pageContent.push(request); return true; },
      }));
      try {
        await provider.open({ url: `${origin}/pwform` });
        if (hold === "blocking") provider.restoreContentHolds([{ origin, classes: ["instruction_override"] }]);
        else provider.restoreContentHolds([], { overflow: true } as never);
        await typeSecret(provider, { name: "site_login", target: { label: "Token" } });
        expect(await (await pageOf(provider)).inputValue("#token")).toBe(SECRET);
        expect(consequential.map((request) => request.kinds)).toEqual([["secret-fill", "password-form"]]);
        expect(pageContent.map((request) => request.kinds)).toEqual([["secret-fill", "password-form"]]);
        // The hold is still there: the fill's approval was of the fill.
        if (hold === "blocking") expect(provider.contentHolds().map((entry) => entry.origin)).toEqual([origin]);
        else expect(provider.contentHoldsOverflow()).toBe(true);
        pageContent.length = 0;
        consequential.length = 0;
        await provider.click({ selector: "#user" });
        expect(pageContent.map((request) => request.kinds)).toEqual([[hold === "blocking" ? "page-content" : "page-content-overflow"]]);
      } finally { await provider.close(); }
    }, 60_000);
  }
});
