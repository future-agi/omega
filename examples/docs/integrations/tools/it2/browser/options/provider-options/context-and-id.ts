// id, engine, headless, launchOptions and contextOptions: which browser starts and what its pages
// look like. Caller options are applied after the provider's own defaults, so yours win.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    id: "orders-browser", // (1)
    engine: "chromium",
    headless: true, // (2)
    launchOptions: { args: ["--js-flags=--expose-gc"] }, // (3)
    contextOptions: { viewport: { width: 800, height: 600 }, locale: "en-GB" }, // (4)
    screenshot: false
  });
  try {
    const page = await browser.open({ url: new URL("/viewport", site).href });
    const lines = [
      `provider: ${page.providerId}, engine: ${browser.engine}`,
      `page says: ${page.textPreview}`
    ];
    for (const line of lines) console.log(line);
    return { page, lines };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
