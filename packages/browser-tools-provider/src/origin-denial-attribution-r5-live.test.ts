// Round 5, real Chromium: the paths a stand-in page cannot show. A host snapshot leaves the agent's evidence, a failed navigation's refused target is read by the
// recorder (the `requestfailed` listener and the record-time target), and `typeSecret` checks its window around the approval. Local fixture servers only.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runsOnBrowserEngine } from "../test/browser-engines.js";
import { BrowserOriginPolicyError, createOmegaPlaywrightBrowserToolsProvider, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

let allowedServer: Server;
let otherServer: Server;
let allowedOrigin = "";
let otherOrigin = "";
let otherPort = 0;
const SECRET = "Qw7mk9zpLr4";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const pageOf = (provider: OmegaPlaywrightBrowserToolsProvider): Promise<Page> => (provider as unknown as { getPage(): Promise<Page> }).getPage();

beforeAll(async () => {
  otherServer = createServer((_request, response) => { response.writeHead(200, { "content-type": "text/plain" }); response.end("other origin reached"); });
  otherOrigin = await listen(otherServer);
  otherPort = Number(new URL(otherOrigin).port);
  allowedServer = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    if (request.url?.startsWith("/secret") === true) {
      response.end(`<!doctype html><title>secret</title><form><input id="token" type="password" aria-label="Token"></form>`);
      return;
    }
    response.end(`<!doctype html><title>allowed</title><button id="tls" onclick="location.href='https://127.0.0.1:${otherPort}/landing'">Go</button>`);
  });
  allowedOrigin = await listen(allowedServer);
});

afterAll(async () => {
  await Promise.all([allowedServer, otherServer].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

const run = runsOnBrowserEngine("chromium");

describe.runIf(run)("origin refusals in real Chromium (round 5)", () => {
  it("RED: a host-classified snapshot reads the agent's evidence without deleting it; the agent's next snapshot lists it", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
    try {
      await provider.open({ url: `${allowedOrigin}/page` });
      const page = await pageOf(provider);
      // A same-tab image of the other origin: refused, listed as evidence, not a failure of the call.
      await page.evaluate((src) => { const image = new Image(); image.src = src; document.body.append(image); }, `${otherOrigin}/pixel.png`);
      await sleep(300);
      const hostRead = await provider.hostNavigation(() => provider.snapshot({ action: "snapshot", includeScreenshot: false }));
      void hostRead;
      const agentRead = await provider.snapshot({ action: "snapshot", includeScreenshot: false });
      const listed = agentRead.evidence["originPolicyDenials"] as Array<{ targetOrigin?: string }> | undefined;
      expect(listed?.map((denial) => denial.targetOrigin)).toEqual([otherOrigin]);
      const next = await provider.snapshot({ action: "snapshot", includeScreenshot: false });
      expect(next.evidence["originPolicyDenials"]).toBeUndefined();
    } finally {
      await provider.close();
    }
  });

  it("guard (drives the recorder's requestfailed listener and record-time target; passes at BASE): a navigation to a refused HTTPS address ends on an error document, and the call raises with the refused target", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
    try {
      await provider.open({ url: `${allowedOrigin}/page` });
      const error = await provider.click({ selector: "#tls", includeScreenshot: false }).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(BrowserOriginPolicyError);
      expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBe(`https://127.0.0.1:${otherPort}`);
    } finally {
      await provider.close();
    }
  });

  describe("typeSecret and the approval wait", () => {
    const secretProvider = (counts: { asked: number; resolved: number }, onAsk: () => void = () => undefined): OmegaPlaywrightBrowserToolsProvider =>
      createOmegaPlaywrightBrowserToolsProvider({
        headless: true, screenshot: false, allowedOrigins: [allowedOrigin],
        secretResolver: () => { counts.resolved += 1; return SECRET; },
        confirmConsequential: async () => { counts.asked += 1; onAsk(); return true; },
      });
    const recordRefusal = (provider: OmegaPlaywrightBrowserToolsProvider, origin: string, owner?: object): void => {
      const inner = provider as unknown as {
        recordOriginPolicyDenial(key: string, denial: Record<string, unknown>, meta: { page?: unknown; provable: boolean }): void;
        currentOriginPolicyKey(): string;
        currentOriginPolicy(): unknown;
        originPolicyDenial(policy: unknown, value: string, phase: string, sessionId?: string, resourceType?: string): Record<string, unknown>;
      };
      inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(inner.currentOriginPolicy(), `${origin}/x`, "route", undefined, "document"), { page: owner ?? { isClosed: () => false }, provable: false });
    };
    const fill = (provider: OmegaPlaywrightBrowserToolsProvider) => provider.typeSecret({ name: "token", target: { selector: "#token" }, includeScreenshot: false } as never);

    it("a call with no pending refusal reaches the approval (it is asked) and fills the field", async () => {
      const counts = { asked: 0, resolved: 0 };
      const provider = secretProvider(counts);
      try {
        await provider.open({ url: `${allowedOrigin}/secret` });
        const checks = vi.spyOn(provider as unknown as { assertDenialWindow(): void }, "assertDenialWindow");
        await expect(fill(provider)).resolves.toBeDefined();
        expect(counts.asked).toBeGreaterThan(0);
        expect(counts.resolved).toBe(1);
        // The window is checked before the secret is resolved, after it is resolved, and once more right before the value is written.
        expect(checks.mock.calls.length).toBeGreaterThanOrEqual(3);
      } finally {
        await provider.close();
      }
    });

    it("a call with a pending refusal raises at the entry: the approval is never asked and no secret is resolved", async () => {
      const counts = { asked: 0, resolved: 0 };
      const provider = secretProvider(counts);
      try {
        await provider.open({ url: `${allowedOrigin}/secret` });
        recordRefusal(provider, otherOrigin);
        await expect(fill(provider)).rejects.toBeInstanceOf(BrowserOriginPolicyError);
        expect(counts.asked).toBe(0);
        expect(counts.resolved).toBe(0);
      } finally {
        await provider.close();
      }
    });

    it("RED: a refusal that lands while the approval is asked fails the call before the secret is resolved or filled", async () => {
      const counts = { asked: 0, resolved: 0 };
      const provider = secretProvider(counts, () => recordRefusal(provider, otherOrigin));
      try {
        await provider.open({ url: `${allowedOrigin}/secret` });
        await expect(fill(provider)).rejects.toBeInstanceOf(BrowserOriginPolicyError);
        expect(counts.asked).toBeGreaterThan(0);
        expect(counts.resolved).toBe(0);
        const page = await pageOf(provider);
        expect(await page.inputValue("#token")).toBe("");
      } finally {
        await provider.close();
      }
    });
  });
});
