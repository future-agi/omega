import { describe, expect, it, vi } from "vitest";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

function fixtureProvider(screenshotFullPage?: boolean) {
  const screenshot = vi.fn(async () => Buffer.from("png-fixture"));
  const page = {
    url: () => "https://example.test/report",
    title: async () => "Report",
    locator: () => ({ innerText: async () => "Report", ariaSnapshot: async () => "- document" }),
    evaluate: async () => ({ items: [], total: 0, truncated: false, visibleTotal: 0, visibleTruncated: false }),
    screenshot,
  };
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    ...(screenshotFullPage !== undefined ? { screenshotFullPage } : {}),
  });
  // Driver seam only; the public snapshot uses the production capture/default-selection path.
  Object.assign(provider, { page });
  return { provider, screenshot };
}

describe("interactive screenshot coordinates", () => {
  it("captures the viewport for coordinates and the whole document as context by default", async () => {
    const { provider, screenshot } = fixtureProvider();
    const result = await provider.snapshot();
    expect(screenshot).toHaveBeenCalledWith({ type: "png", fullPage: false, scale: "css" });
    expect(screenshot).toHaveBeenCalledWith({ type: "png", fullPage: true, scale: "css" });
    expect(result).toMatchObject({ screenshotCoordinateSpace: "viewport-css", screenshotContextMimeType: "image/png" });
    expect(result.screenshot).toBe(Buffer.from("png-fixture").toString("base64"));
    expect(result.screenshotContext).toBe(Buffer.from("png-fixture").toString("base64"));
  });

  it("captures the full-page context first, so the viewport image is the latest state", async () => {
    const { provider, screenshot } = fixtureProvider();
    await provider.snapshot();
    expect(screenshot.mock.calls.map((call) => (call[0] as unknown as { fullPage: boolean }).fullPage)).toEqual([true, false]);
  });

  it("captures viewport CSS pixels only with screenshotFullPage: false, matching mouse.click", async () => {
    const { provider, screenshot } = fixtureProvider(false);
    const result = await provider.snapshot();
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(screenshot).toHaveBeenCalledWith({ type: "png", fullPage: false, scale: "css" });
    expect(result).toMatchObject({ screenshotCoordinateSpace: "viewport-css" });
    expect(result.screenshotContext).toBeUndefined();
  });

  it("keeps the viewport shot and drops only the context image when the full page is over the cap", async () => {
    const screenshot = vi.fn(async (options: { fullPage: boolean }) => Buffer.alloc(options.fullPage ? 5000 : 100, 1));
    const provider = createOmegaPlaywrightBrowserToolsProvider({ maxScreenshotBytes: 1000 });
    Object.assign(provider, { page: {
      url: () => "https://example.test/report", title: async () => "Report",
      locator: () => ({ innerText: async () => "Report", ariaSnapshot: async () => "- document" }),
      evaluate: async () => ({ items: [], total: 0, truncated: false, visibleTotal: 0, visibleTruncated: false }), screenshot
    } });
    const result = await provider.snapshot();
    expect(result.screenshot).toBeDefined();
    expect(result.screenshotContext).toBeUndefined();
    expect(result).toMatchObject({ screenshotCoordinateSpace: "viewport-css", screenshotContextOmitted: true, screenshotContextOmissionReason: "capture_too_large" });
  });
});

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("scrolled canvas screenshot targeting", () => {
  it.each([1, 2])("matches screenshot pixels to click coordinates at device scale %i", async deviceScaleFactor => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ contextOptions: { deviceScaleFactor } });
    const html = `<!doctype html><title>Canvas</title><body style="margin:0;height:2400px">
      <canvas width="100" height="100" style="position:absolute;left:40px;top:900px" onclick="document.title='Canvas hit'"></canvas>
      <script>const c=document.querySelector('canvas');c.getContext('2d').fillRect(0,0,100,100);window.scrollTo(0,700);</script>`;
    try {
      const observed = await provider.open({ url: `data:text/html,${encodeURIComponent(html)}` });
      expect(observed.screenshot).toBeDefined();
      const png = Buffer.from(observed.screenshot!, "base64");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 800]);
      // The target is 200 CSS pixels down in this viewport, not document y=900.
      const clicked = await provider.click({ x: 90, y: 250 });
      expect(clicked.title).toBe("Canvas hit");
    } finally {
      await provider.close();
    }
  });
});

describe("tool delivery of the two images", () => {
  const base = { protocol: "omega-browser-tool-result/v1", providerId: "fixture", action: "snapshot", url: "http://127.0.0.1/x", title: "t", textPreview: "" };
  const run = async (extra: Record<string, unknown>) => {
    const { createBrowserToolsForProvider } = await import("./index.js");
    const provider = { snapshot: async () => ({ ...base, screenshot: "VklFV1BPUlQ=", screenshotMimeType: "image/png", screenshotCoordinateSpace: "viewport-css", ...extra }) };
    const tool = createBrowserToolsForProvider(provider as never).find((t) => t.name === "browser_snapshot")!;
    const media: { type: string; data: string; metadata?: Record<string, unknown> }[] = [];
    const result = await tool.execute({ includeScreenshot: true } as never, { emitMedia: (parts: typeof media) => { media.push(...parts.filter((part) => part.type === "image")); return { accepted: true }; } } as never);
    return { result: result as Record<string, unknown>, media };
  };

  it("sends the viewport image first, then the full-page image labelled as context only", async () => {
    const { result, media } = await run({ screenshotContext: "RlVMTFBBR0U=", screenshotContextMimeType: "image/png", screenshotContextBytes: 9 });
    expect(media.map((part) => part.data)).toEqual(["VklFV1BPUlQ=", "RlVMTFBBR0U="]);
    expect(media[1]!.metadata).toMatchObject({ role: "full-page-context", coordinates: "not for coordinates" });
    expect(media[0]!.metadata?.role).toBe("viewport");
    expect(JSON.stringify(result)).not.toContain("RlVMTFBBR0U=");
    expect(result).toMatchObject({ screenshotContextDeliveredAsMedia: true });
  });

  it("sends the viewport image alone when there is no context image", async () => {
    const { result, media } = await run({});
    expect(media).toHaveLength(1);
    expect(result.screenshotContextDeliveredAsMedia).toBeUndefined();
  });

  it("never puts the context image in the JSON content: without emitMedia, or when its media is refused", async () => {
    const { createBrowserToolsForProvider } = await import("./index.js");
    const full = { screenshotContext: "RlVMTFBBR0U=", screenshotContextMimeType: "image/png", screenshotContextBytes: 9 };
    const provider = { snapshot: async () => ({ ...base, screenshot: "VklFV1BPUlQ=", screenshotMimeType: "image/png", ...full }) };
    const tool = createBrowserToolsForProvider(provider as never).find((t) => t.name === "browser_snapshot")!;
    const noMedia = await tool.execute({ includeScreenshot: true } as never, {} as never);
    expect(JSON.stringify(noMedia)).not.toContain("RlVMTFBBR0U=");
    let calls = 0;
    const refused = await tool.execute({ includeScreenshot: true } as never, { emitMedia: () => (++calls === 1 ? { accepted: true } : { accepted: false, reason: "budget_exceeded" }) } as never);
    expect(JSON.stringify(refused)).not.toContain("RlVMTFBBR0U=");
    expect(refused).toMatchObject({ screenshotContextDeliveredAsMedia: false, screenshotContextOmissionReason: "media_rejected" });
  });
});
