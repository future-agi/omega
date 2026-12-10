// autoActivateNewTabs: a link that opens a new tab, clicked with the option off and on. The
// provider's current page is where the next browser tool acts.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const lines: string[] = [];
  for (const autoActivateNewTabs of [false, true]) {
    const browser = createOmegaPlaywrightBrowserToolsProvider({
      autoActivateNewTabs, // (1)
      screenshot: false
    });
    try {
      await browser.open({ url: new URL("/track", site).href });
      await browser.click({ text: "All orders in a new tab" }); // (2)
      const openedUrl = new URL("/orders", site).href;
      const activeUrl = new URL(autoActivateNewTabs ? "/orders" : "/track", site).href;
      const deadline = Date.now() + 5_000;
      let tabs = await browser.listTabs(); // (3)
      while (!tabs.some((tab) => tab.url === openedUrl) || browser.currentUrl() !== activeUrl) {
        if (Date.now() >= deadline) throw new Error("The new tab did not become ready within 5 seconds.");
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        tabs = await browser.listTabs();
      }
      const current = new URL(browser.currentUrl()).pathname;
      lines.push(`autoActivateNewTabs ${autoActivateNewTabs}: ${tabs.length} tabs, on ${current}`);
    } finally {
      await browser.close();
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
