import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAgentProcessRef, createInMemoryBrowserArtifactSink } from "@omega/core";

import { ALLOWED_ORIGIN_ENGINES, runsOnBrowserEngine } from "../test/browser-engines.js";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { createPlaywrightBrowserSessionProvider } from "./session-provider.js";

let allowedServer: Server;
let otherServer: Server;
let allowedOrigin = "";
let otherOrigin = "";
const allowedRequests: string[] = [];
const otherRequests: string[] = [];

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function allowedPage(): string {
  return `<!doctype html>
<html><head><title>Allowed origin</title></head><body>
  <p id="form-status"></p><form action="${otherOrigin}/form" method="post"><input id="form-value" name="value" value="safe"><button id="form-submit" type="submit" onclick="document.querySelector('#form-status').textContent='form-fired'">Submit</button></form>
  <p id="fetch-status"></p><button id="fetch" onclick="fetch('${otherOrigin}/fetch', { method: 'POST' }).then(() => document.querySelector('#fetch-status').textContent='fetch-unexpected').catch(() => document.querySelector('#fetch-status').textContent='fetch-blocked')">Fetch</button>
  <p id="xhr-status"></p><button id="xhr" onclick="const request = new XMLHttpRequest(); request.onerror = () => document.querySelector('#xhr-status').textContent='xhr-blocked'; request.onload = () => document.querySelector('#xhr-status').textContent='xhr-unexpected'; request.open('POST', '${otherOrigin}/xhr'); request.send('x')">XHR</button>
  <p id="popup-status"></p><button id="popup" onclick="document.querySelector('#popup-status').textContent='popup-fired'; window.open('${otherOrigin}/popup', '_blank')">Popup</button>
  <button id="popup-redirect" onclick="window.open('${allowedOrigin}/redirect', '_blank')">Popup redirect</button>
  <p id="service-worker-status"></p><button id="service-worker" onclick="(async () => { try { await navigator.serviceWorker.register('/sw.js'); await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => setTimeout(() => reject(new Error('service worker blocked')), 100))]); await fetch('/through-service-worker'); document.querySelector('#service-worker-status').textContent='service-worker-active'; } catch { document.querySelector('#service-worker-status').textContent='service-worker-blocked'; } })()">Service worker</button>
</body></html>`;
}

beforeAll(async () => {
  otherServer = createServer((request, response) => {
    otherRequests.push(request.url ?? "/");
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("other origin reached");
  });
  otherOrigin = await listen(otherServer);
  allowedServer = createServer((request, response) => {
    const url = request.url ?? "/";
    allowedRequests.push(url);
    if (url === "/redirect") {
      response.writeHead(302, { location: `${otherOrigin}/redirect-target` });
      response.end();
      return;
    }
    if (url === "/redirect-via-allowed") {
      response.writeHead(302, { location: `${allowedOrigin}/redirect-to-other` });
      response.end();
      return;
    }
    if (url === "/redirect-to-other") {
      response.writeHead(302, { location: `${otherOrigin}/redirect-chain-target` });
      response.end();
      return;
    }
    if (url === "/sw.js") {
      response.writeHead(200, { "content-type": "application/javascript" });
      response.end(
        `self.addEventListener('fetch', (event) => { if (new URL(event.request.url).pathname === '/through-service-worker') event.respondWith(fetch('${otherOrigin}/service-worker-egress')); });`
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(allowedPage());
  });
  allowedOrigin = await listen(allowedServer);
});

afterAll(async () => {
  await Promise.all([close(allowedServer), close(otherServer)]);
});

describe.each(ALLOWED_ORIGIN_ENGINES)("managed allowed-origin policy - live %s", (engine) => {
  const run = runsOnBrowserEngine(engine);
  it.runIf(run).each(["redirect", "form"] as const)(
    "a refused %s document creates no background favicon denial and permits the next allowed navigation",
    async (kind) => {
      const firstOtherRequest = otherRequests.length;
      const page = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
      try {
        await page.open({ url: `${allowedOrigin}/controls` });
        const documentDenial = { code: "browser_origin_not_allowed", targetOrigin: otherOrigin, resourceType: "document" };
        type Denials = Array<{ resourceType?: string }> | undefined;
        const denials: Array<{ resourceType?: string }> = [];
        if (kind === "redirect") {
          await expect(page.openTab(`${allowedOrigin}/redirect`)).rejects.toMatchObject({ name: "BrowserOriginPolicyError", denial: documentDenial });
        } else {
          // The click throws when the form's refused document is recorded before the click returns; when the refusal
          // arrives later (Firefox and WebKit under load), the click's own result or a later snapshot reports it.
          try {
            const clicked = await page.click({ selector: "#form-submit", includeScreenshot: false });
            denials.push(...((clicked.evidence.originPolicyDenials as unknown as Denials) ?? []));
          } catch (error) {
            expect(error).toMatchObject({ name: "BrowserOriginPolicyError", denial: documentDenial });
          }
        }
        // A real browser wait observes any automatic resources spawned by the provider's local 451 page.
        // The denied document remains in evidence; a synthetic page must not start a new favicon request.
        // A refusal that no earlier call raised is raised by the wait that follows (every call raises what is pending), once.
        const observe = async (): Promise<void> => {
          try {
            const settled = await page.waitFor({ ms: 100, includeScreenshot: false });
            denials.push(...((settled.evidence.originPolicyDenials as unknown as Denials) ?? []));
          } catch (error) {
            expect(error).toMatchObject({ name: "BrowserOriginPolicyError", denial: documentDenial });
            denials.push((error as { readonly denial: { resourceType?: string } }).denial);
          }
        };
        for (let waited = 0; waited < 2_000 && !denials.some((denial) => denial.resourceType === "document"); waited += 100) await observe();
        await observe();
        expect(denials).toEqual(expect.arrayContaining([expect.objectContaining(documentDenial)]));
        expect(denials.every((denial) => denial.resourceType === "document")).toBe(true);
        expect(otherRequests.slice(firstOtherRequest)).toEqual([]);
        const next = await page.open({ url: `${allowedOrigin}/controls?after=${kind}` });
        expect(next.title).toBe("Allowed origin");
        expect(next.evidence.originPolicyDenials).toBeUndefined();
        expect(otherRequests.slice(firstOtherRequest)).toEqual([]);
      } finally {
        await page.close();
      }
    }
  );
  it.runIf(run)(
    "aborts denied navigation, redirect, form, fetch/XHR, popup, and service-worker egress before the other origin receives a request; concurrent sessions stay isolated",
    async () => {
      // Each engine's run starts from empty request logs: the concurrent step below reaches the other origin on purpose.
      otherRequests.length = 0;
      allowedRequests.length = 0;
      const page = createOmegaPlaywrightBrowserToolsProvider({ confirmConsequential: async () => true, engine, headless: true, screenshot: false });
      const sessions = createPlaywrightBrowserSessionProvider({
        page,
        artifactSink: createInMemoryBrowserArtifactSink()
      });
      const agent = createAgentProcessRef({ id: "origin-policy-live-agent" });
      let controlsVisit = 0;
      const drive = async <T>(sessionId: string, origins: readonly string[], operation: () => Promise<T>): Promise<T> =>
        sessions.withSession(sessionId, async () => {
          await sessions.bindSessionAllowedOrigins(sessionId, origins);
          await sessions.ensureOpen(sessionId, agent);
          return operation();
        });
      const runBlockedAction = async (selector: string): Promise<void> => {
        let outcome: unknown;
        try {
          outcome = await drive("task-a", [allowedOrigin], () => page.click({ selector, includeScreenshot: false }));
        } catch (error) {
          outcome = error;
        }
        // A refusal that arrives after the click returned is raised by the wait that follows.
        let settled: unknown;
        try {
          settled = await drive("task-a", [allowedOrigin], () => page.waitFor({ ms: 100, includeScreenshot: false }));
        } catch (error) {
          settled = error;
        }
        const denial = typeof outcome === "object" && outcome !== null
          ? (outcome as { readonly denial?: unknown }).denial
          : undefined;
        expect(otherRequests).toEqual([]);
        expect(JSON.stringify({ denial, outcome, settled })).toContain("browser_origin_not_allowed");
        controlsVisit += 1;
        await drive("task-a", [allowedOrigin], () => page.open({ url: `${allowedOrigin}/controls?visit=${controlsVisit}` }));
      };

      try {
        await expect(drive("task-a", [allowedOrigin], () => page.open({ url: `${otherOrigin}/direct` }))).rejects.toMatchObject({
          name: "BrowserOriginPolicyError",
          denial: {
            protocol: "omega-browser-origin-policy-denial/v1",
            code: "browser_origin_not_allowed",
            phase: "preflight",
            targetOrigin: otherOrigin
          }
        });
        expect(otherRequests).toEqual([]);

        await drive("task-a", [allowedOrigin], () => page.open({ url: `${allowedOrigin}/` }));
        await expect(drive("task-a", [allowedOrigin], () => page.open({ url: `${allowedOrigin}/redirect` }))).rejects.toMatchObject({
          name: "BrowserOriginPolicyError",
          denial: {
            code: "browser_origin_not_allowed",
            phase: "route",
            targetOrigin: otherOrigin
          }
        });
        expect(otherRequests).toEqual([]);

        await expect(drive("task-a", [allowedOrigin], () => page.open({ url: `${allowedOrigin}/redirect-via-allowed` }))).rejects.toMatchObject({
          name: "BrowserOriginPolicyError",
          denial: { code: "browser_origin_not_allowed", targetOrigin: otherOrigin }
        });
        expect(otherRequests).toEqual([]);

        await expect(drive("task-a", [allowedOrigin], () => page.openTab(`${allowedOrigin}/redirect`))).rejects.toMatchObject({
          name: "BrowserOriginPolicyError",
          denial: { code: "browser_origin_not_allowed", targetOrigin: otherOrigin }
        });
        expect(otherRequests).toEqual([]);

        // openTab is a take-over verb: it raised the refusal to its own caller, and the agent's next call raises it once more.
        await expect(drive("task-a", [allowedOrigin], () => page.open({ url: `${allowedOrigin}/controls` }))).rejects.toMatchObject({
          name: "BrowserOriginPolicyError",
          denial: { code: "browser_origin_not_allowed", targetOrigin: otherOrigin }
        });
        await drive("task-a", [allowedOrigin], () => page.open({ url: `${allowedOrigin}/controls` }));
        await runBlockedAction("#form-submit");
        await runBlockedAction("#fetch");
        await runBlockedAction("#xhr");
        await runBlockedAction("#popup");
        await runBlockedAction("#popup-redirect");

        // The service worker's refused fetch has no tab or frame the engine reports, so it is raised, once, by the first call that sees it:
        // the click, the wait, the read, or the call after them. Each of those is repeated once when it raised.
        const raising = async <T>(operation: () => Promise<T>): Promise<T | undefined> => {
          try {
            return await operation();
          } catch (error) {
            expect(error).toMatchObject({ name: "BrowserOriginPolicyError", denial: { code: "browser_origin_not_allowed" } });
            return undefined;
          }
        };
        await raising(() => drive("task-a", [allowedOrigin], () => page.click({ selector: "#service-worker", includeScreenshot: false })));
        for (let quiet = 0, attempts = 0; quiet < 2 && attempts < 20; attempts += 1) {
          quiet = (await raising(() => drive("task-a", [allowedOrigin], () => page.waitFor({ ms: 200, includeScreenshot: false })))) === undefined ? 0 : quiet + 1;
        }
        expect(await drive("task-a", [allowedOrigin], () => page.pageText())).toContain("service-worker-blocked");
        expect(otherRequests).toEqual([]);

        // The same browser provider is shared, but the session drive serializes each task and recreates a context
        // under its own immutable policy. Both allowed requests arrive; each cross-origin attempt remains dry.
        await Promise.all([
          drive("task-a", [allowedOrigin], () => page.open({ url: `${allowedOrigin}/concurrent-a` })),
          drive("task-b", [otherOrigin], () => page.open({ url: `${otherOrigin}/concurrent-b` }))
        ]);
        expect(allowedRequests).toContain("/concurrent-a");
        expect(otherRequests).toContain("/concurrent-b");

        await expect(drive("task-a", [allowedOrigin], () => page.open({ url: `${otherOrigin}/cross-from-a` }))).rejects.toMatchObject({
          denial: { targetOrigin: otherOrigin }
        });
        await expect(drive("task-b", [otherOrigin], () => page.open({ url: `${allowedOrigin}/cross-from-b` }))).rejects.toMatchObject({
          denial: { targetOrigin: allowedOrigin }
        });
        expect(otherRequests).not.toContain("/cross-from-a");
        expect(allowedRequests).not.toContain("/cross-from-b");
        await expect(sessions.bindSessionAllowedOrigins("task-a", [otherOrigin])).rejects.toMatchObject({ code: "invalid_input" });
      } finally {
        await page.close();
      }
    },
    60_000
  );
});
