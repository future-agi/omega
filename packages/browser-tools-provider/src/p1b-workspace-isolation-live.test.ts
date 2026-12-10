import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Browser, BrowserContext, Page } from "playwright";
import { createOmegaPlaywrightBrowserToolsProvider, resolveChromiumExecutablePath, type OmegaBrowserToolsProviderOptions } from "./index.js";

const executablePath = resolveChromiumExecutablePath();
type Internals = { browser: Browser; context: BrowserContext; page: Page };

describe("P1B live workspace process/profile isolation", () => {
  it.skipIf(executablePath === undefined)("keeps A process, context, cookie, localStorage and navigation history separate from B", async () => {
    const server = createServer((_request, response) => { response.writeHead(200, { "Content-Type": "text/html" }); response.end("<!doctype html><title>fixture</title><body>workspace isolation fixture</body>"); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const make = (workspaceId: string) => createOmegaPlaywrightBrowserToolsProvider({
      screenshot: false, workspaceBinding: { workspaceId }, launchOptions: { executablePath, args: ["--no-sandbox"] },
    } as OmegaBrowserToolsProviderOptions);
    const a = make("a"); const b = make("b");
    try {
      await a.open({ url: `${origin}/a-only`, includeScreenshot: false });
      const ai = a as unknown as Internals;
      await ai.context.addCookies([{ name: "workspaceMarker", value: "A-fixture", url: origin }]);
      await ai.page.evaluate(() => { localStorage.setItem("workspaceMarker", "A-fixture"); history.pushState({}, "", "/a-history-only"); });
      await b.open({ url: `${origin}/b-only`, includeScreenshot: false });
      const bi = b as unknown as Internals;
      expect(ai.browser).not.toBe(bi.browser); expect(ai.context).not.toBe(bi.context);
      const browserPid = async (browser: Browser) => {
        const channel = await browser.newBrowserCDPSession();
        try { const processes = await channel.send("SystemInfo.getProcessInfo"); return processes.processInfo.find(p => p.type === "browser")?.id; }
        finally { await channel.detach(); }
      };
      const pidA = await browserPid(ai.browser); const pidB = await browserPid(bi.browser);
      expect(pidA).toBeTypeOf("number"); expect(pidB).toBeTypeOf("number"); expect(pidA).not.toBe(pidB);
      expect((await ai.context.cookies()).some(c => c.name === "workspaceMarker")).toBe(true);
      expect((await bi.context.cookies()).some(c => c.name === "workspaceMarker")).toBe(false);
      expect(await ai.page.evaluate(() => localStorage.getItem("workspaceMarker"))).toBe("A-fixture");
      expect(await bi.page.evaluate(() => localStorage.getItem("workspaceMarker"))).toBeNull();
      const channel = await bi.context.newCDPSession(bi.page);
      try {
        const navigation = await channel.send("Page.getNavigationHistory");
        expect(navigation.entries.some(entry => entry.url.includes("a-only") || entry.url.includes("a-history-only"))).toBe(false);
      } finally { await channel.detach(); }
    } finally {
      await Promise.all([a.close(), b.close()]);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 30_000);
});
