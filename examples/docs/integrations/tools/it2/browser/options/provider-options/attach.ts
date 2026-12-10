// cdpEndpoint: drive a Chromium that is already running, such as one in a container or on a remote
// desktop, instead of launching one. close() then disconnects and leaves that browser running.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(cdpEndpoint = "http://127.0.0.1:9222", site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    cdpEndpoint, // (1)
    allowedOrigins: [new URL(site).origin],
    screenshot: false
  });
  const page = await browser.open({ url: site }); // (2)
  console.log(`attached and opened: ${page.title}`);
  await browser.close(); // (3)
  return page;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
