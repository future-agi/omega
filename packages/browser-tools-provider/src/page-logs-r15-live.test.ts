import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REGRESSION_CHROMIUM } from "../test/browser-regression-live-fixture.js";
import { createOmegaPlaywrightBrowserToolsProvider, type OmegaBrowserToolsProviderOptions, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

/**
 * Round 15 in real Chromium: the console text in the native evidence diagnostics has the remembered secret values replaced before the redactor cuts, folds
 * or collapses the text, and a record that ends with `Bearer` withholds the next record of the evidence as it does for the console tools. Every value is made up.
 */
const live = REGRESSION_CHROMIUM !== undefined && process.env["OMEGA_BROWSER_TOOLS_REAL"] === "1";
const maybe = live ? describe : describe.skip;

const AT_505 = "QZ9kLmNpRsTuVwXy";
const TWO_BLANKS = "QZ9jAbCd  eFgHqrst  iJkLwxyz";
const BLANKS_AT_505 = "QZ9mAbCd  eFgHqrst  iJkLwxyz";
const URL_LIKE = "QZ9u@https://h.example.test/pQZ9vwxyz?x=1QZ9tail";
const BEARER_TOKEN = "QZ9TokenAbCdEfGhIjKl";

let server: Server;
let origin = "";
beforeAll(async () => {
  if (!live) return;
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(`<!doctype html><title>Evidence</title><input id="token" type="text" aria-label="Token"><main>evidence</main>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  if (!live) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const pageOf = (provider: OmegaPlaywrightBrowserToolsProvider): Promise<Page> => (provider as unknown as { getPage(): Promise<Page> }).getPage();
const typeSecret = (provider: OmegaPlaywrightBrowserToolsProvider, input: Record<string, unknown>) =>
  (provider as unknown as { typeSecret(input: unknown): Promise<Record<string, unknown>> }).typeSecret(input);

function makeProvider(secret: string): OmegaPlaywrightBrowserToolsProvider {
  return createOmegaPlaywrightBrowserToolsProvider({
    headless: true, screenshot: false, launchOptions: { executablePath: REGRESSION_CHROMIUM },
    secretResolver: () => secret,
  } as OmegaBrowserToolsProviderOptions);
}

async function evidenceTexts(provider: OmegaPlaywrightBrowserToolsProvider): Promise<string[]> {
  const evidence = await provider.captureNativeEvidence({ maxScreenshotBytes: 1_000_000, maxAccessibilitySnapshotBytes: 2_000 });
  return evidence.console.records.map((record) => record.text);
}

/** No head and no tail of four or more characters of the value stands in the text, as it is or with its runs of blanks made one. */
function expectNoFragment(texts: string[], secret: string): void {
  const joined = texts.join("\n");
  for (const value of new Set([secret, secret.replace(/\s+/gu, " ")])) {
    for (let size = value.length; size >= 4; size -= 1) {
      const head = value.slice(0, size);
      const tail = value.slice(-size);
      // `https://` alone is not part of the value: a fragment has to hold a character the made-up value adds.
      if (/QZ9|[a-z]{4}/u.test(head) && head !== "http" && head !== "https" && !"https://".startsWith(head)) expect(joined, `head of ${size}`).not.toContain(head);
      if (/QZ9|[a-z]{4}/u.test(tail)) expect(joined, `tail of ${size}`).not.toContain(tail);
    }
  }
}

maybe("round 15: native evidence console text (real Chromium)", () => {
  const cases: Array<[string, string, (secret: string) => string]> = [
    ["a remembered secret that starts at character 505 of a long record", AT_505, (secret) => `${"x".repeat(505)}${secret}`],
    ["a remembered secret that holds two blanks in a row", TWO_BLANKS, (secret) => `note ${secret} end`],
    ["a remembered secret with two blanks in a row that starts at character 505", BLANKS_AT_505, (secret) => `${"x".repeat(505)}${secret}`],
    ["a remembered secret with a URL-like part", URL_LIKE, (secret) => `opening ${secret} now`],
  ];
  for (const [label, secret, record] of cases) {
    it(`holds no head or tail of ${label}`, async () => {
      const provider = makeProvider(secret);
      try {
        provider.bindSession("session-a");
        await provider.open({ url: `${origin}/page`, includeScreenshot: false });
        await typeSecret(provider, { name: "site_password", target: { label: "Token" } });
        const page = await pageOf(provider);
        await page.evaluate((text) => console.log(text), record(secret));
        await provider.waitFor({ ms: 300, includeScreenshot: false });
        const texts = await evidenceTexts(provider);
        process.stdout.write(`evidence texts (${label}): ${JSON.stringify(texts.map((text) => text.slice(-80)))}\n`);
        expectNoFragment(texts, secret);
      } finally { await provider.close(); }
    }, 60_000);
  }

  it("withholds the record that follows `Authorization: Bearer` when it comes within one second", async () => {
    const provider = makeProvider("unused-QZ9-value");
    try {
      provider.bindSession("session-a");
      await provider.open({ url: `${origin}/page`, includeScreenshot: false });
      const page = await pageOf(provider);
      await page.evaluate((token) => { console.log("Authorization: Bearer"); console.log(token); }, BEARER_TOKEN);
      await provider.waitFor({ ms: 300, includeScreenshot: false });
      const texts = await evidenceTexts(provider);
      process.stdout.write(`evidence texts (bearer): ${JSON.stringify(texts)}\n`);
      expect(texts.join("\n")).not.toContain(BEARER_TOKEN);
    } finally { await provider.close(); }
  }, 60_000);
});
