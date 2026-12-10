// screenshotFullPage: the same long page with the whole-page context image (the default), then with the viewport
// image alone. Sizes are read from the PNG headers of the images each result carries.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const lines: string[] = [];
  for (const screenshotFullPage of [true, false]) {
    const browser = createOmegaPlaywrightBrowserToolsProvider({
      screenshotFullPage, // (1)
      contextOptions: { viewport: { width: 800, height: 600 } }
    });
    try {
      const page = await browser.open({ url: new URL("/article", site).href });
      const viewport = Buffer.from(page.screenshot ?? "", "base64"); // (2)
      const context = Buffer.from(page.screenshotContext ?? "", "base64"); // (3)
      const shown = `viewport ${viewport.readUInt32BE(16)}x${viewport.readUInt32BE(20)}`;
      const whole = context.length === 0 ? "no context image" : `context ${context.readUInt32BE(16)} px wide, ${context.readUInt32BE(20) > 600 ? "taller than" : "no taller than"} the viewport`;
      lines.push(`screenshotFullPage ${screenshotFullPage}: ${shown}, ${whole}`);
    } finally {
      await browser.close();
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
