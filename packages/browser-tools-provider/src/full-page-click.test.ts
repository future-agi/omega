import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";

import { createBrowserToolSchemaTemplates, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

const BROWSER_AVAILABLE = (() => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();
// OMEGA_BROWSER_TOOLS_REAL=1 says a real browser is required: a missing one fails here instead of skipping.
const BROWSER_REQUIRED = process.env.OMEGA_BROWSER_TOOLS_REAL === "1";

describe("a required real browser is present", () => {
  it.runIf(BROWSER_REQUIRED)("has Playwright's Chromium installed", () => {
    expect(BROWSER_AVAILABLE).toBe(true);
  });
});

// Three buttons in a 3000px page; the viewport is 800px tall.
const PAGE = `<!doctype html><title>start</title><body style="margin:0;height:3000px">
  <button style="position:absolute;left:100px;top:100px;width:120px;height:40px" onclick="document.title='top'">top</button>
  <button style="position:absolute;left:300px;top:1500px;width:120px;height:40px" onclick="document.title='middle'">middle</button>
  <button style="position:absolute;left:500px;top:2500px;width:120px;height:40px" onclick="document.title='bottom'">bottom</button>`;
const dataUrl = (html: string) => `data:text/html,${encodeURIComponent(html)}`;
const url = dataUrl(PAGE);
const size = (base64: string) => {
  const bytes = Buffer.from(base64, "base64");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.byteLength };
};

let server: Server;
let origin = "";
const longPage = (lines: number) => `<!doctype html><title>long</title><body style="margin:0">${Array.from({ length: lines }, (_, i) =>
  `<div style="height:20px;font:12px monospace;color:rgb(${(i * 37) % 255},${(i * 91) % 255},${(i * 53) % 255})">line ${i} ${"x".repeat(i % 97)} ${(i * 7919).toString(36)}</div>`).join("")}
  <button style="position:fixed;left:100px;top:100px;width:120px;height:40px" onclick="document.title='clicked'">go</button>`;
beforeAll(async () => {
  server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(longPage(request.url?.includes("huge") ? 3000 : 400));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.skipIf(!BROWSER_AVAILABLE && !BROWSER_REQUIRED)("full-page screenshots are context; clicks use the viewport shot", () => {
  it("attaches the whole document as context and the viewport shot for coordinates", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
    try {
      const observed = await provider.open({ url });
      expect(observed.screenshotCoordinateSpace).toBe("viewport-css");
      expect(size(observed.screenshot!)).toMatchObject({ width: 1280, height: 800 });
      expect(observed.screenshotContextMimeType).toBe("image/png");
      expect(size(observed.screenshotContext!)).toMatchObject({ width: 1280, height: 3000 });
      expect(observed.screenshotContextBytes).toBe(size(observed.screenshotContext!).bytes);
    } finally {
      await provider.close();
    }
  });

  it("clicks a point chosen from the viewport shot, with the context image present", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
    try {
      await provider.open({ url });
      expect((await provider.click({ x: 160, y: 120 })).title).toBe("top");
      const scrolled = await provider.scroll({ direction: "bottom" });
      expect(scrolled.screenshotContext).toBeDefined();
      // The page is 3000px tall and the viewport 800px, so the bottom button (document y 2500-2540) now sits at viewport y 300-340.
      expect((await provider.click({ x: 560, y: 320 })).title).toBe("bottom");
    } finally {
      await provider.close();
    }
  });

  it("does not scroll or map a coordinate click", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
    try {
      await provider.open({ url });
      // Document y 1520 is off screen. As a viewport point it lies below the 800px viewport: nothing scrolls to it and nothing is clicked.
      const result = await provider.click({ x: 360, y: 1520 }).catch(() => undefined);
      expect(result?.title ?? "start").toBe("start");
      const state = await (provider as unknown as { page: { evaluate: (fn: () => unknown) => Promise<unknown> } }).page.evaluate(() => window.scrollY);
      expect(state).toBe(0);
    } finally {
      await provider.close();
    }
  });

  it("keeps the viewport shot and the click when the full-page capture is over the byte cap", async () => {
    const reference = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
    let viewportBytes = 0;
    let fullBytes = 0;
    try {
      const observed = await reference.open({ url: `${origin}/long` });
      viewportBytes = size(observed.screenshot!).bytes;
      fullBytes = size(observed.screenshotContext!).bytes;
    } finally {
      await reference.close();
    }
    expect(fullBytes).toBeGreaterThan(viewportBytes * 1.5);
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, maxScreenshotBytes: Math.floor((viewportBytes + fullBytes) / 2) });
    try {
      const observed = await provider.open({ url: `${origin}/long` });
      expect(size(observed.screenshot!).height).toBe(800);
      expect(observed.screenshotContext).toBeUndefined();
      expect(observed.screenshotContextOmitted).toBe(true);
      expect(observed.screenshotContextOmissionReason).toBe("capture_too_large");
      expect(observed.screenshotCoordinateSpace).toBe("viewport-css");
      expect((await provider.click({ x: 160, y: 120 })).title).toBe("clicked");
    } finally {
      await provider.close();
    }
  });

  it("works on a page with a fixed header: viewport coordinates hit what the viewport shot shows", async () => {
    const html = `<!doctype html><title>fixed</title><body style="margin:0;height:3000px">
      <header style="position:fixed;top:0;left:0;width:1280px;height:80px;background:#ccc" onclick="document.title='header'">header</header>
      <button style="position:absolute;left:100px;top:1300px;width:120px;height:40px" onclick="document.title='link'">link</button>
      <script>window.scrollTo(0,1000)</script>`;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
    try {
      await provider.open({ url: dataUrl(html) });
      expect((await provider.click({ x: 160, y: 300 })).title).toBe("link");
      expect((await provider.click({ x: 600, y: 40 })).title).toBe("header");
    } finally {
      await provider.close();
    }
  });

  it("works on a page whose inner element scrolls", async () => {
    const html = `<!doctype html><title>inner</title><body style="margin:0"><style>html,body{height:100%;overflow:hidden;margin:0}main{height:100%;overflow:auto}</style>
      <main><div style="height:3000px;position:relative"><button style="position:absolute;left:100px;top:2000px;width:120px;height:40px" onclick="document.title='inner-hit'">deep</button></div></main>
      <script>document.querySelector('main').scrollTop=1500</script>`;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
    try {
      const observed = await provider.open({ url: dataUrl(html) });
      expect(observed.screenshotCoordinateSpace).toBe("viewport-css");
      expect(size(observed.screenshot!).height).toBe(800);
      expect((await provider.click({ x: 160, y: 520 })).title).toBe("inner-hit");
    } finally {
      await provider.close();
    }
  });

  it("keeps the context image from changing the page's scroll position or layout", async () => {
    const html = `<!doctype html><title>s</title><body style="margin:0;height:4000px"><div id=h style="height:100vh"></div><script>window.scrollTo(0,900)</script>`;
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
    try {
      const observed = await provider.open({ url: dataUrl(html) });
      expect(size(observed.screenshotContext!).height).toBe(4000);
      const state = await (provider as unknown as { page: { evaluate: (fn: () => unknown) => Promise<unknown> } }).page.evaluate(() => ({ y: window.scrollY, h: document.getElementById("h")!.getBoundingClientRect().height }));
      expect(state).toEqual({ y: 900, h: 800 });
    } finally {
      await provider.close();
    }
  });

  it("returns native evidence for a long page without throwing", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, resolveInjectedStorageState: () => undefined });
    try {
      provider.bindSession("long-page");
      await provider.open({ url: `${origin}/huge`, includeScreenshot: false });
      const evidence = await provider.captureNativeEvidence();
      expect(evidence.screenshotBytes).toBeGreaterThan(8);
      expect(evidence.screenshotBytes).toBeLessThanOrEqual(1_000_000);
      expect(size(Buffer.from(evidence.screenshotPng).toString("base64")).height).toBe(800);
    } finally {
      await provider.close();
    }
  }, 30_000);

  it("keeps viewport-only shots with screenshotFullPage: false", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshotFullPage: false });
    try {
      const observed = await provider.open({ url });
      expect(observed.screenshotCoordinateSpace).toBe("viewport-css");
      expect(observed.screenshotContext).toBeUndefined();
      expect((await provider.click({ x: 160, y: 120 })).title).toBe("top");
    } finally {
      await provider.close();
    }
  });
});

describe("the tool text says exactly what the images are", () => {
  it("names the viewport as the coordinate space and the full-page image as context only", () => {
    const click = createBrowserToolSchemaTemplates().find((tool) => tool.name === "browser_click")!;
    expect(click.description).toMatch(/viewport-css/);
    expect(click.description).toMatch(/not for coordinates/i);
    expect(click.description).not.toMatch(/document-css/);
    const props = (click.inputSchema as { properties: { x: { description: string }; y: { description: string } } }).properties;
    expect(props.x.description).toMatch(/viewport/i);
    expect(props.x.description).not.toMatch(/document-css/);
    expect(props.y.description).not.toMatch(/document-css/);
  });
});
