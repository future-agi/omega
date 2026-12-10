import { createServer } from "node:net";
import { describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";
import { CdpTakeoverChannel } from "./cdp-takeover.js";
import { resolveChromiumExecutablePath } from "./index.js";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (address === null || typeof address === "string") throw new Error("Missing CDP fixture port");
  return address.port;
}

describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("a3-takeover-ux-01 — native CDP viewport", () => {
  it("hits a small center control on an adopted page with no Playwright viewport", async () => {
    const port = await freePort();
    const context = await chromium.launchPersistentContext("", {
      headless: true,
      executablePath: resolveChromiumExecutablePath(),
      viewport: null,
      args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", "--window-size=800,600"]
    });
    let attached: Browser | undefined;
    let channel: CdpTakeoverChannel | undefined;
    try {
      const nativePage = context.pages()[0]!;
      await nativePage.setContent(`<!doctype html><html><head><style>
        html,body{margin:0;overflow:hidden}
        button{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:60px;height:30px}
        </style></head><body><button id="target" onclick="this.textContent='Clicked'">Target</button></body></html>`);
      attached = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const page = attached.contexts()[0]!.pages()[0]!;
      expect(page.viewportSize()).toBeNull();
      // The native window's content height can vary by Chromium build; use its actual CSS geometry.
      const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
      expect(viewport.width).toBeLessThan(1280);
      expect(viewport.height).toBeLessThan(720);
      channel = new CdpTakeoverChannel(page);
      await channel.start({ onFrame: () => undefined, heartbeatIntervalMs: 0 });
      await channel.dispatch({ type: "mouse", action: "down", nx: 0.5, ny: 0.5 });
      await channel.dispatch({ type: "mouse", action: "up", nx: 0.5, ny: 0.5 });
      await expect.poll(() => page.locator("#target").textContent()).toBe("Clicked");
    } finally {
      await channel?.stop();
      await attached?.close();
      await context.close();
    }
  }, 30_000);
});
