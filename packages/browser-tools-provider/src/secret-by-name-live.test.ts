import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ToolRegistry } from "@omega/core";

import { REGRESSION_CHROMIUM } from "../test/browser-regression-live-fixture.js";
import {
  createOmegaBrowserTools,
  createOmegaPlaywrightBrowserToolsProvider,
  registerOmegaBrowserTools,
  type BrowserConsequentialRequest,
  type OmegaBrowserToolsProviderOptions,
  type OmegaPlaywrightBrowserToolsProvider,
} from "./index.js";

/** Made-up values. The TOTP seed is the RFC 6238 test seed ("12345678901234567890" in base32). */
const SECRET = "Zx9-made-up-value-7Q";
const RFC_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const NO_RESOLVER_ERROR = "Browser secrets are not available in this deployment: the host supplies no secret resolver.";
const NOT_AVAILABLE_ERROR = "No secret is available for this name on this origin; nothing was typed.";

const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

let serverA: Server;
let serverB: Server;
let originA = "";
let originB = "";

/** Every page echoes what is typed into its fields into its own text, its console and the server, as a hostile page would. */
function pageHtml(kind: string): string {
  const script = `<script>
    const echo = document.getElementById("echo");
    for (const input of document.querySelectorAll("input")) input.addEventListener("input", () => {
      echo.textContent = "echo:" + input.value; console.log("typed:" + input.value); document.title = "t:" + input.value;
    });
  </script>`;
  if (kind === "login") {
    return `<!doctype html><title>login</title><form action="#" onsubmit="return false">
      <input id="user" type="text" aria-label="Username"><input id="pw" type="password" aria-label="Password">
      <input id="code" type="text" aria-label="Code"><button type="submit">Go</button></form><div id="echo"></div>${script}`;
  }
  if (kind === "frame") return `<!doctype html><title>frame</title><iframe id="f" src="${originB}/plain"></iframe>`;
  return `<!doctype html><title>plain</title><input id="token" type="text" aria-label="Token"><div id="echo"></div>${script}`;
}

async function listen(server: Server, host: string): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://${host}:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  if (!live) return;
  const make = () => createServer((request, response) => {
    const kind = (request.url ?? "/").replace(/^\//u, "").split("?")[0] || "plain";
    response.writeHead(200, { "content-type": "text/html" });
    response.end(pageHtml(kind));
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

type Resolver = NonNullable<OmegaBrowserToolsProviderOptions["secretResolver"]>;

function makeProvider(extra: Partial<OmegaBrowserToolsProviderOptions> = {}): OmegaPlaywrightBrowserToolsProvider {
  return createOmegaPlaywrightBrowserToolsProvider({
    headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
    ...extra,
  } as OmegaBrowserToolsProviderOptions);
}

const pageOf = (provider: OmegaPlaywrightBrowserToolsProvider): Promise<Page> =>
  (provider as unknown as { getPage(): Promise<Page> }).getPage();

const byOrigin: Resolver = ({ name, origin }) => (origin === originA ? (name.endsWith("_totp") ? RFC_SEED : SECRET) : undefined);

const typeSecret = (provider: OmegaPlaywrightBrowserToolsProvider, input: Record<string, unknown>) =>
  (provider as unknown as { typeSecret(input: unknown): Promise<Record<string, unknown>> }).typeSecret(input);

maybe("browser_type_secret in actual Chromium", () => {
  it("fills the value on the origin the resolver answers for, and asks the resolver with the page's origin", async () => {
    const asked: Array<{ name: string; origin: string }> = [];
    const provider = makeProvider({ secretResolver: (request: { name: string; origin: string }) => { asked.push(request); return byOrigin(request); } });
    try {
      await provider.open({ url: `${originA}/plain` });
      const result = await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
      expect(await (await pageOf(provider)).locator("#token").inputValue()).toBe(SECRET);
      expect(asked).toEqual([{ name: "site_password", origin: originA }]);
      expect((result["evidence"] as Record<string, unknown>)["typedSecret"]).toBe("<secret:site_password>");
    } finally { await provider.close(); }
  }, 60_000);

  it("refuses on an origin the resolver has nothing for, and types nothing", async () => {
    const asked: string[] = [];
    const provider = makeProvider({ secretResolver: (request: { name: string; origin: string }) => { asked.push(request.origin); return byOrigin(request); } });
    try {
      await provider.open({ url: `${originB}/plain` });
      await expect(typeSecret(provider, { name: "site_password", target: { label: "Token" } })).rejects.toThrow(NOT_AVAILABLE_ERROR);
      expect(asked).toEqual([originB]);
      expect(await (await pageOf(provider)).locator("#token").inputValue()).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("refuses when the resolver throws, without carrying its message", async () => {
    const provider = makeProvider({ secretResolver: () => { throw new Error(`vault says ${SECRET}`); } });
    try {
      await provider.open({ url: `${originA}/plain` });
      const error = await typeSecret(provider, { name: "site_password", target: { label: "Token" } }).catch((e: Error) => e);
      expect((error as Error).message).toBe(NOT_AVAILABLE_ERROR);
      expect(await (await pageOf(provider)).locator("#token").inputValue()).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("refuses when the page left the origin between the resolve and the fill", async () => {
    let provider!: OmegaPlaywrightBrowserToolsProvider;
    const resolver: Resolver = async (request) => {
      await (await pageOf(provider)).goto(`${originB}/plain`);
      return byOrigin(request) ?? SECRET;
    };
    provider = makeProvider({ secretResolver: resolver });
    try {
      await provider.open({ url: `${originA}/plain` });
      await expect(typeSecret(provider, { name: "site_password", target: { label: "Token" } })).rejects.toThrow(/nothing was typed/u);
      expect(await (await pageOf(provider)).locator("#token").inputValue()).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("refuses a field inside an iframe of another origin, without asking the resolver", async () => {
    const asked: string[] = [];
    const provider = makeProvider({ secretResolver: (request: { name: string; origin: string }) => { asked.push(request.origin); return SECRET; } });
    try {
      await provider.open({ url: `${originA}/frame` });
      const snapshot = await provider.snapshot({ action: "snapshot" });
      const ref = /textbox "Token" \[ref=([A-Za-z0-9_-]+)\]/u.exec(String(snapshot.accessibilitySnapshot))?.[1];
      expect(ref, String(snapshot.accessibilitySnapshot)).toBeDefined();
      await expect(typeSecret(provider, { name: "site_password", target: { ref } })).rejects.toThrow("browser_type_secret was not done: the field is not in the page's top frame on the page's origin; nothing was typed.");
      const frame = (await pageOf(provider)).frames().find((candidate) => candidate.url().startsWith(originB));
      expect(frame).toBeDefined();
      expect(await frame!.locator("#token").inputValue()).toBe("");
      expect(asked).toEqual([]);
    } finally { await provider.close(); }
  }, 60_000);

  it("shows the value nowhere in a result, snapshot, error, event or evidence, and `<secret:NAME>` where it would be", async () => {
    const requests: BrowserConsequentialRequest[] = [];
    const provider = makeProvider({
      screenshot: true, resolveInjectedStorageState: () => undefined,
      secretResolver: byOrigin, confirmConsequential: (request: BrowserConsequentialRequest) => { requests.push(request); return true; },
    });
    try {
      provider.bindSession("session-a");
      await provider.open({ url: `${originA}/plain` });
      const result = await typeSecret(provider, { name: "site_password", target: { label: "Token" }, includeScreenshot: true });
      const snapshot = await provider.snapshot({ action: "snapshot", includeHtml: true, includeScreenshot: true });
      const failure = await typeSecret(provider, { name: "site_password", target: { label: "No such field" }, timeoutMs: 300 }).catch((error: Error) => error.message);
      const evidence = await provider.captureNativeEvidence();
      const page = await pageOf(provider);
      const raw = await page.screenshot({ type: "png" });
      const seen = JSON.stringify({ result, snapshot, failure, requests, console: evidence.console, network: evidence.network, a11y: evidence.accessibilitySnapshot }, (_, v) => v);
      expect(seen).not.toContain(SECRET);
      expect(seen).not.toContain(encodeURIComponent(SECRET));
      expect(JSON.stringify(result)).toContain("<secret:site_password>");
      expect(String(snapshot.textPreview)).toContain("echo:<secret:site_password>");
      expect(evidence.console.records.map((record) => record.text).join("\n")).toMatch(/typed:<secret:(site_password>|\[REDACTED\])/u); // the key-based redaction runs after the scrub and may turn the marker into [REDACTED]; the value is gone either way
      // pixels: the text field's value is masked in the provider's screenshots
      expect(snapshot.screenshot).toBeDefined();
      expect(snapshot.screenshot).not.toBe(raw.toString("base64"));
      expect(Buffer.from(evidence.screenshotPng).equals(raw)).toBe(false);
    } finally { await provider.close(); }
  }, 90_000);

  it("types the RFC 6238 code at a fixed clock for a name ending _totp, and the seed is nowhere in the output", async () => {
    const provider = makeProvider({ secretResolver: byOrigin, secretClock: () => 59_000 });
    try {
      await provider.open({ url: `${originA}/plain` });
      const result = await typeSecret(provider, { name: "bank_totp", target: { label: "Token" } });
      expect(await (await pageOf(provider)).locator("#token").inputValue()).toBe("287082");
      const snapshot = await provider.snapshot({ action: "snapshot", includeHtml: true });
      const seen = JSON.stringify({ result, snapshot });
      expect(seen).not.toContain(RFC_SEED);
      expect(seen).not.toContain("287082");
      expect(seen).toContain("<secret:bank_totp>");
    } finally { await provider.close(); }
  }, 60_000);

  it("types a code, not the seed, for a mixed-case _TOTP name, and keeps a static value scrubbed after many codes", async () => {
    let now = 59_000;
    const provider = makeProvider({ secretResolver: (request: { name: string; origin: string }) => (request.name === "static_pw" ? SECRET : RFC_SEED), secretClock: () => now });
    try {
      await provider.open({ url: `${originA}/plain` });
      await typeSecret(provider, { name: "static_pw", target: { label: "Token" } });
      for (let step = 0; step < 12; step += 1) { now += 30_000; await typeSecret(provider, { name: "bank_TOTP", target: { label: "Token" } }); }
      expect(await (await pageOf(provider)).locator("#token").inputValue()).not.toContain(RFC_SEED);
      await (await pageOf(provider)).locator("#token").fill(SECRET);
      expect(JSON.stringify(await provider.snapshot({ action: "snapshot" }))).not.toContain(SECRET);
    } finally { await provider.close(); }
  }, 60_000);

  it("refuses a malformed TOTP seed without echoing it", async () => {
    const provider = makeProvider({ secretResolver: () => "not base32 !!", secretClock: () => 59_000 });
    try {
      await provider.open({ url: `${originA}/plain` });
      const error = await typeSecret(provider, { name: "bank_totp", target: { label: "Token" } }).catch((e: Error) => e);
      expect((error as Error).message).not.toContain("not base32");
      expect(await (await pageOf(provider)).locator("#token").inputValue()).toBe("");
    } finally { await provider.close(); }
  }, 60_000);

  it("still asks the consequential question for a password form, and types only once approved", async () => {
    const requests: BrowserConsequentialRequest[] = [];
    let answer = false;
    const provider = makeProvider({ secretResolver: byOrigin, confirmConsequential: (request: BrowserConsequentialRequest) => { requests.push(request); return answer; } });
    try {
      await provider.open({ url: `${originA}/login` });
      await expect(typeSecret(provider, { name: "site_password", target: { label: "Password" } })).rejects.toThrow(/was not approved/u);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ tool: "browser_type_secret", origin: originA });
      expect(requests[0]!.kinds).toContain("password-form");
      expect(await (await pageOf(provider)).locator("#pw").inputValue()).toBe("");
      answer = true;
      await typeSecret(provider, { name: "site_password", target: { label: "Password" } });
      expect(await (await pageOf(provider)).locator("#pw").inputValue()).toBe(SECRET);
      expect(JSON.stringify(requests)).not.toContain(SECRET);
    } finally { await provider.close(); }
  }, 60_000);

  it("refuses a password form when no approver is configured", async () => {
    const provider = makeProvider({ secretResolver: byOrigin });
    try {
      await provider.open({ url: `${originA}/login` });
      await expect(typeSecret(provider, { name: "site_password", target: { label: "Password" } })).rejects.toThrow(/nothing was done/u);
      expect(await (await pageOf(provider)).locator("#pw").inputValue()).toBe("");
    } finally { await provider.close(); }
  }, 60_000);
});

describe("browser_type_secret availability", () => {
  it("is not in the tool list without a resolver, and a direct call is refused with a fixed error", async () => {
    const withoutResolver = createOmegaBrowserTools({ screenshot: false });
    expect(withoutResolver.map((tool) => tool.name)).not.toContain("browser_type_secret");
    expect(() => registerOmegaBrowserTools(new ToolRegistry(), { screenshot: false }).schemas(["browser_type_secret"])).toThrow(/Unknown tool/u);
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
    await expect(typeSecret(provider, { name: "site_password", target: { label: "Token" } })).rejects.toThrow(NO_RESOLVER_ERROR);
  });

  it("is in the tool list with a resolver, and its description tells the model to use names and not values", () => {
    const tools = createOmegaBrowserTools({ screenshot: false, secretResolver: () => undefined });
    const tool = tools.find((candidate) => candidate.name === "browser_type_secret");
    expect(tool).toBeDefined();
    expect(tool!.description).toMatch(/name, not the value/u);
    const properties = (tool!.inputSchema as { properties: Record<string, unknown>; required: string[] });
    expect(properties.required).toEqual(["name", "target"]);
    expect(Object.keys(properties.properties)).toEqual(expect.arrayContaining(["name", "target"]));
    expect(Object.keys((properties.properties["target"] as { properties: object }).properties)).toEqual(["ref", "selector", "label", "role", "name"]);
    expect(Object.keys(properties.properties)).not.toContain("text");
    expect(Object.keys(properties.properties)).not.toContain("value");
  });

  it("rejects a resolver that is not a function and a name that is not a plain identifier", async () => {
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ secretResolver: "vault" } as unknown as OmegaBrowserToolsProviderOptions)).toThrow(TypeError);
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, secretResolver: () => SECRET });
    for (const name of ["", " ", "has space", "x".repeat(129), 5, undefined]) {
      await expect(typeSecret(provider, { name, target: { label: "Token" } })).rejects.toThrow("browser_type_secret name must be 1 to 128 letters, digits, dots, dashes or underscores.");
    }
  });
});
