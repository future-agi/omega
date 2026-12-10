// takeoverFrameTimeoutMs: a take-over stream whose page dies. The browser is one the provider
// attaches to (a Chromium the test starts with a DevTools port), as a take-over desktop is. The
// stream sends no frames (reporter-only, as a noVNC take-over runs), so only the watchdog can
// notice that the page is gone.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(cdpEndpoint = "http://127.0.0.1:9222", site = "http://127.0.0.1:8080/") {
  const lines: string[] = [];
  for (const takeoverFrameTimeoutMs of [300, 0]) {
    const browser = createOmegaPlaywrightBrowserToolsProvider({
      cdpEndpoint,
      takeoverFrameTimeoutMs, // (1)
      screenshot: false
    });
    let ended = false;
    browser.onDisconnect(() => (ended = true)); // (2)
    try {
      await browser.open({ url: site });
      await browser.startScreencast({ onFrame: () => {}, reporterOnly: true }); // (3)
      await browser.closeTab(browser.activeTabId()!); // (4)
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      lines.push(`takeoverFrameTimeoutMs ${takeoverFrameTimeoutMs}: take-over ended: ${ended}`);
    } finally {
      await browser.close();
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
