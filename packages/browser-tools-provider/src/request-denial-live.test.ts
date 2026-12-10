// `denyRequestUrl` refuses a request at the provider's own network layer, whatever its resource type: a public page's
// image, CSS background, fetch, redirect hop and WebSocket to a denied host do not reach it, so nothing from it can be
// painted into a screenshot or read into the text. The denied host here is a second loopback server (a stand-in for a
// private address); the predicate is what the agent harness supplies for its default reach.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { browserEngineInstalled } from "../test/browser-engines.js";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

let publicServer: Server;
let deniedServer: Server;
let publicOrigin = "";
let deniedOrigin = "";
const deniedRequests: string[] = [];
const deniedUpgrades: string[] = [];

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");

function pageHtml(): string {
  return `<!doctype html><html><head><title>Public page</title>
<style>#bg{width:20px;height:20px;background-image:url(${deniedOrigin}/bg.png)}</style></head><body>
<img id="img" src="${deniedOrigin}/img.png" width="20" height="20">
<img id="hop" src="${publicOrigin}/redirect.png" width="20" height="20">
<div id="bg"></div><p id="fetch">pending</p><p id="ws">pending</p><p id="own">public text</p>
<script>
fetch("${deniedOrigin}/data").then(() => { document.getElementById("fetch").textContent = "fetch-reached"; }).catch(() => { document.getElementById("fetch").textContent = "fetch-blocked"; });
try { const socket = new WebSocket("${deniedOrigin.replace("http:", "ws:")}/socket");
  socket.onopen = () => { document.getElementById("ws").textContent = "ws-open"; };
  socket.onerror = () => { document.getElementById("ws").textContent = "ws-blocked"; };
  socket.onclose = () => { if (document.getElementById("ws").textContent === "pending") document.getElementById("ws").textContent = "ws-blocked"; };
} catch { document.getElementById("ws").textContent = "ws-blocked"; }
</script></body></html>`;
}

const runnable = browserEngineInstalled("chromium");

beforeAll(async () => {
  deniedServer = createServer((request, response) => {
    deniedRequests.push(request.url ?? "/");
    response.writeHead(200, { "content-type": "image/png", "access-control-allow-origin": "*" });
    response.end(PIXEL);
  });
  deniedServer.on("upgrade", (request, socket) => { deniedUpgrades.push(request.url ?? "/"); socket.destroy(); });
  deniedOrigin = await listen(deniedServer);
  publicServer = createServer((request, response) => {
    if (request.url === "/redirect.png") {
      response.writeHead(302, { location: `${deniedOrigin}/redirected.png` });
      response.end();
      return;
    }
    if (request.url === "/redirect-page") {
      response.writeHead(302, { location: `${deniedOrigin}/redirected-page` });
      response.end();
      return;
    }
    if (request.url === "/hop") {
      response.writeHead(302, { location: `${deniedOrigin}/hopped` });
      response.end();
      return;
    }
    if (request.url === "/popup") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><title>popup page</title><a id="go" target="_blank" href="/hop">go</a><button id="open" onclick="window.open('/hop')">open</button>
<script>new SharedWorker(URL.createObjectURL(new Blob(['fetch("${deniedOrigin}/shared-fetch").catch(() => {})'])));</script>`);
      return;
    }
    if (request.url === "/frame") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><img src="/hop">`);
      return;
    }
    if (request.url === "/outer") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><iframe src="${publicOrigin.replace("127.0.0.1", "localhost")}/frame"></iframe>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(pageHtml());
  });
  publicOrigin = await listen(publicServer);
});

afterAll(async () => {
  await new Promise<void>((resolve) => publicServer.close(() => resolve()));
  await new Promise<void>((resolve) => deniedServer.close(() => resolve()));
});

describe.skipIf(!runnable)("denyRequestUrl (live Chromium)", () => {
  it("no request of any type to a denied host completes, and the page text carries nothing from it", async () => {
    deniedRequests.length = 0;
    deniedUpgrades.length = 0;
    const deniedHost = new URL(deniedOrigin).host;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, denyRequestUrl: (url) => new URL(url).host === deniedHost });
    try {
      const opened = await provider.open({ url: `${publicOrigin}/` });
      await new Promise((resolve) => setTimeout(resolve, 800));
      const text = JSON.stringify(await provider.snapshot({ action: "snapshot" }));
      expect(opened.url).toBe(`${publicOrigin}/`);
      expect(text).toContain("public text");
      expect(text).toContain("fetch-blocked");
      expect(text).toContain("ws-blocked");
      expect(text).not.toContain("fetch-reached");
      expect(text).not.toContain("ws-open");
      expect(deniedRequests).toEqual([]);
      expect(deniedUpgrades).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("without the option the same page reaches the denied host (the control)", async () => {
    deniedRequests.length = 0;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false });
    try {
      await provider.open({ url: `${publicOrigin}/` });
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(deniedRequests).toContain("/img.png");
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a redirect of a document to a denied host, in the first tab or a new one, settles locally and does not reach it", async () => {
    deniedRequests.length = 0;
    const deniedHost = new URL(deniedOrigin).host;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, denyRequestUrl: (url) => new URL(url).host === deniedHost });
    try {
      await provider.open({ url: `${publicOrigin}/redirect-page` }).catch(() => undefined);
      expect(deniedRequests).toEqual([]);
      await provider.openTab(`${publicOrigin}/redirect-page`).catch(() => undefined);
      expect(deniedRequests).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it("a predicate that throws refuses the request, and a non-function is refused at construction", async () => {
    deniedRequests.length = 0;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, denyRequestUrl: (url) => { if (url.includes("/img.png")) throw new Error("boom"); return false; } });
    try {
      await provider.open({ url: `${publicOrigin}/` });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(deniedRequests).not.toContain("/img.png");
    } finally {
      await provider.close();
    }
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ denyRequestUrl: "no" as unknown as () => boolean })).toThrow("denyRequestUrl must be a function.");
  }, 60_000);

  it("a popup's redirect hop, a shared worker's fetch and a cross-site frame's redirect hop do not reach a denied host", async () => {
    deniedRequests.length = 0;
    const deniedHost = new URL(deniedOrigin).host;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, denyRequestUrl: (url) => new URL(url).host === deniedHost });
    try {
      await provider.open({ url: `${publicOrigin}/popup` });
      await provider.click({ selector: "#open" }).catch(() => undefined);
      await provider.click({ selector: "#go" }).catch(() => undefined);
      await provider.open({ url: `${publicOrigin}/outer` });
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(deniedRequests).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 60_000);
});
