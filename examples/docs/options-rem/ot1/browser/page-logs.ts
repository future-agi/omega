// browser_console_messages and browser_network_requests against the fixture's /diagnose page, which
// logs three console messages (one mentions a token) and requests /api/items?key=secret-2,
// /api/stock (refused by the example's rule) and /gone.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    screenshot: false,
    denyRequestUrl: (url) => new URL(url).pathname === "/api/stock" // (1)
  });
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/diagnose", site).href });
    await browser.waitFor({ text: "Ready" });
    const all = await browser.consoleMessages({ maxMessages: 3 }); // (2)
    lines.push(...all.messages.map((m) => `console ${m.sequence} ${m.type}: ${m.text}`));
    lines.push(`returned ${all.returned}, truncated ${all.truncated}, dropped ${all.dropped}`);
    const errors = await browser.consoleMessages({ level: "error", maxMessages: 1 }); // (3)
    lines.push(`level error: ${errors.messages.map((m) => `${m.sequence} ${m.text}`).join("; ")}`);
    const newer = await browser.consoleMessages({ sinceSequence: 2, maxMessages: 1 }); // (4)
    lines.push(`sinceSequence 2: ${newer.messages.map((m) => m.sequence).join(", ")}`);
    const fetches = await browser.networkRequests({ resourceTypes: ["fetch"] }); // (5)
    for (const r of fetches.requests) {
      const outcome = r.refused ? "refused" : `${r.status}, ${r.bytes} bytes`;
      lines.push(`${r.method} ${r.url} ${outcome}`);
    }
    const failed = await browser.networkRequests({ failedOnly: true }); // (6)
    lines.push(`failedOnly: ${failed.requests.map((r) => r.url).join(", ")}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
