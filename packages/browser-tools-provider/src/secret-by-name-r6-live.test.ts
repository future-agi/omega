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
import { configureSecrets, OMEGA_BROWSER_SECRET_MOVED_ERROR, rememberSecret, scrubSecrets } from "./secret-by-name.js";

/** Made-up values: no real credential. */
const SECRET = "Qw7mk9zpLr4";
const PERCENT_SECRET = "a b%41c";
const SECRET_FILL_KIND = "secret-fill";

const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let server: Server;
let originA = "";
let originB = "";

const FIELD = `<input id="token" type="text" aria-label="Token">`;

function pageHtml(url: URL): string {
  const kind = url.pathname.replace(/^\//u, "") || "plain";
  if (kind === "pwform") {
    return `<!doctype html><title>pwform</title><form method="post" action="/landed"><input id="user" type="text" aria-label="User"><input id="token" type="password" aria-label="Token"></form>`;
  }
  if (kind === "frames") return `<!doctype html><title>frames</title>${FIELD}<div id="slot"></div>`;
  return `<!doctype html><title>plain</title>${FIELD}<button id="go" type="button">Open</button>`;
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
const failure = (promise: Promise<unknown>): Promise<string> => promise.then(() => "no error", (error: Error) => error.message);
const context = { signal: new AbortController().signal } as unknown as ToolExecutionContext;

maybe("browser secrets r6: a held origin never gets a weaker gate than an unheld one", () => {
  it("a password form on a held origin with only confirmPageContent is refused like an unheld origin: nothing typed, resolver not called", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const resolved: string[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => { resolved.push("resolver"); return SECRET; },
      confirmPageContent: (request: BrowserConsequentialRequest) => { asked.push(request); return true; },
    }));
    try {
      await provider.open({ url: `${originA}/pwform` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      const error = await failure(typeSecret(provider, { name: "site_login", target: { label: "Token" } }));
      expect(error).toMatch(/browser_type_secret is consequential \(form with a password field\) and needs approval, but no approver is configured; nothing was done/u);
      expect(asked).toEqual([]);
      expect(resolved).toEqual([]);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("the same fill with confirmConsequential refusing and confirmPageContent approving is refused: nothing typed", async () => {
    const consequential: BrowserConsequentialRequest[] = [];
    const resolved: string[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => { resolved.push("resolver"); return SECRET; },
      confirmPageContent: () => true,
      confirmConsequential: (request: BrowserConsequentialRequest) => { consequential.push(request); return false; },
    }));
    try {
      await provider.open({ url: `${originA}/pwform` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      const error = await failure(typeSecret(provider, { name: "site_login", target: { label: "Token" } }));
      expect(error).toMatch(/was not approved/u);
      expect(consequential).toHaveLength(1);
      expect(resolved).toEqual([]);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("the combined question has the kinds [secret-fill, password-form] and a reason that names the consequential part", async () => {
    const consequential: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => SECRET,
      confirmConsequential: (request: BrowserConsequentialRequest) => { consequential.push(request); return true; },
    }));
    try {
      await provider.open({ url: `${originA}/pwform` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      await typeSecret(provider, { name: "site_login", target: { label: "Token" } });
      expect(consequential).toHaveLength(1);
      expect(consequential[0]?.kinds).toEqual([SECRET_FILL_KIND, "password-form"]);
      expect(consequential[0]?.reason).toMatch(/also consequential: form with a password field/u);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe(SECRET);
    } finally { await provider.close(); }
  }, 60_000);

  it("a fill that is not consequential on a held origin still goes to confirmPageContent", async () => {
    const pageContent: BrowserConsequentialRequest[] = [];
    const consequential: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => SECRET,
      confirmPageContent: (request: BrowserConsequentialRequest) => { pageContent.push(request); return true; },
      confirmConsequential: (request: BrowserConsequentialRequest) => { consequential.push(request); return false; },
    }));
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      await typeSecret(provider, { name: "site_login", target: { label: "Token" } });
      expect(pageContent.map((request) => request.kinds)).toEqual([[SECRET_FILL_KIND]]);
      expect(consequential).toEqual([]);
    } finally { await provider.close(); }
  }, 60_000);

  it("the reason names the held origin, and says so when the held origins did not all fit", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => SECRET,
      confirmPageContent: (request: BrowserConsequentialRequest) => { asked.push(request); return true; },
    }));
    try {
      await provider.open({ url: `${originA}/plain` });
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]);
      await typeSecret(provider, { name: "site_login", target: { label: "Token" } });
      expect(asked[0]?.reason).toBe(`a secret named "site_login" is filled on a page with held origin(s) ${originA}`);
    } finally { await provider.close(); }
    const overflowAsked: BrowserConsequentialRequest[] = [];
    const overflowed = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => SECRET,
      confirmPageContent: (request: BrowserConsequentialRequest) => { overflowAsked.push(request); return true; },
    }));
    try {
      await overflowed.open({ url: `${originA}/plain` });
      overflowed.restoreContentHolds([], { secretOverflow: true } as never);
      await typeSecret(overflowed, { name: "site_login", target: { label: "Token" } });
      expect(overflowAsked[0]?.reason).toBe(`a secret named "site_login" is filled while the session's held origins did not all fit in what it stores`);
    } finally { await overflowed.close(); }
  }, 60_000);
});

maybe("browser secrets r6: the held origins are read again after the question", () => {
  it("a hold that appears while the resolver runs refuses the fill with the moved error", async () => {
    const holder: { provider?: OmegaPlaywrightBrowserToolsProvider } = {};
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => { holder.provider?.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }]); return SECRET; },
    }));
    holder.provider = provider;
    try {
      await provider.open({ url: `${originA}/plain` });
      const error = await failure(typeSecret(provider, { name: "site_login", target: { label: "Token" } }));
      expect(error).toBe(OMEGA_BROWSER_SECRET_MOVED_ERROR);
      expect(await (await pageOf(provider)).inputValue("#token")).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("a held frame that appears while the question is open refuses the fill with the moved error", async () => {
    const holder: { provider?: OmegaPlaywrightBrowserToolsProvider } = {};
    const resolved: string[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => { resolved.push("resolver"); return SECRET; },
      confirmPageContent: async () => {
        // The frame is added inside the approver, after the question was put and before the answer comes back.
        const open = await pageOf(holder.provider as OmegaPlaywrightBrowserToolsProvider);
        await open.evaluate((src) => { const frame = document.createElement("iframe"); frame.src = src; document.getElementById("slot")!.append(frame); }, `${originB}/plain`);
        await expect.poll(() => open.frames().some((frame) => frame.url().startsWith(originB))).toBe(true);
        return true;
      },
    }));
    holder.provider = provider;
    try {
      await provider.open({ url: `${originA}/frames` });
      const page = await pageOf(provider);
      // Both origins are held before the call; the other origin has no frame on the page yet, so only the page's own origin is asked about.
      provider.restoreContentHolds([{ origin: originA, classes: ["credential_prompt"] }, { origin: originB, classes: ["credential_prompt"] }]);
      const error = await failure(typeSecret(provider, { name: "site_login", target: { label: "Token" } }));
      expect(error).toBe(OMEGA_BROWSER_SECRET_MOVED_ERROR);
      expect(await page.inputValue("#token")).toBe("");
      expect(resolved).toEqual(["resolver"]);
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser secrets r6: the question carries no value", () => {
  it("the origin and the reason of a consequential question pass through the scrub", async () => {
    const asked: BrowserConsequentialRequest[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider(makeOptions({
      secretResolver: () => SECRET,
      confirmConsequential: (request: BrowserConsequentialRequest) => { asked.push(request); return true; },
    }));
    try {
      rememberSecret(provider, "host_pin", "127.0.0.1");
      // The reason of a password form reads "form with a password field"; a remembered value that appears in it must be replaced.
      rememberSecret(provider, "word_pin", "password");
      await provider.open({ url: `${originA}/pwform` });
      await typeSecret(provider, { name: "site_login", target: { label: "Token" } });
      expect(asked).toHaveLength(1);
      expect(asked[0]?.origin).toBeDefined();
      expect(JSON.stringify(asked)).not.toContain("127.0.0.1");
      expect(asked[0]?.origin).toContain("<secret:host_pin>");
      expect(asked[0]?.reason).toBe("form with a <secret:word_pin> field");
      expect(asked[0]?.reason).not.toContain("password");
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser secrets r6: the tool layer", () => {
  it("a source that forwards typeSecret, and so would not have its results scrubbed, is not offered browser_type_secret", async () => {
    const options = makeOptions({ secretResolver: () => SECRET });
    const provider = createOmegaPlaywrightBrowserToolsProvider(options);
    try {
      await provider.open({ url: `${originA}/plain` });
      const forwarding = {
        secretsEnabled: () => provider.secretsEnabled(),
        typeSecret: (input: never, signal?: AbortSignal) => provider.typeSecret(input, signal),
        snapshot: (...args: Parameters<typeof provider.snapshot>) => provider.snapshot(...args),
      };
      const tools = createBrowserToolsForProvider(forwarding as never, options);
      expect(tools.find((candidate) => candidate.name === "browser_type_secret")).toBeUndefined();
    } finally { await provider.close(); }
  }, 60_000);
});

maybe("browser secrets r6: a value with a literal percent escape", () => {
  it("a page that sets the value into its address shows no raw value in the snapshot url or the tab list", async () => {
    const options = makeOptions({ secretResolver: () => PERCENT_SECRET });
    const provider = createOmegaPlaywrightBrowserToolsProvider(options);
    const tools = createBrowserToolsForProvider(provider, options);
    const call = async (name: string, input: Record<string, unknown>): Promise<Record<string, unknown>> =>
      tools.find((tool) => tool.name === name)!.execute(input as never, context) as Promise<Record<string, unknown>>;
    try {
      await call("browser_open", { url: `${originA}/plain` });
      await call("browser_type_secret", { name: "site_login", target: { label: "Token" } });
      const page = await pageOf(provider);
      await page.evaluate((value) => { history.replaceState(null, "", `/plain?v=${value}`); }, PERCENT_SECRET);
      const snapshot = await call("browser_snapshot", {});
      const tabs = await call("browser_list_tabs", {});
      for (const text of [JSON.stringify(snapshot), JSON.stringify(tabs)]) {
        expect(text).not.toContain("a%20b%41c");
        expect(text).not.toContain(PERCENT_SECRET);
      }
      expect(snapshot["url"]).toContain("<secret:site_login>");
    } finally { await provider.close(); }
  }, 60_000);
});

describe("browser secrets r6: URL-parser spellings (unit)", () => {
  it("a value that holds a literal %HH keeps its parser spelling masked", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: () => PERCENT_SECRET });
    rememberSecret(owner, "pw", PERCENT_SECRET);
    expect(scrubSecrets(owner, { url: "http://h/?v=a%20b%41c" })).toEqual({ url: "http://h/?v=<secret:pw>" });
  });

  it("a spelling that the parser cut at # or ? still does not mask", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: () => "my pass#word1" });
    rememberSecret(owner, "pw", "my pass#word1");
    expect(scrubSecrets(owner, { text: "gap%20here and my%20pass stay" })).toEqual({ text: "gap%20here and my%20pass stay" });
  });
});

describe("browser secrets r6: a value that ends in a space or control character (unit)", () => {
  it("the address a page builds from it, which the parser strips at the end, keeps its spelling masked", () => {
    const owner = {};
    configureSecrets(owner, { secretResolver: () => "pass word12 " });
    rememberSecret(owner, "pw", "pass word12 ");
    expect(scrubSecrets(owner, { url: "http://h/?pass%20word12" })).toEqual({ url: "http://h/?<secret:pw>" });
  });
});
