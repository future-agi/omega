// browser_navigate against the fixture: /visits says how many times the server has served it, and
// /keys is a second page to go back and forward between.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const path = (url: string) => new URL(url).pathname;
  const lines: string[] = [];
  try {
    const first = await browser.open({ url: new URL("/visits", site).href });
    lines.push(`open /visits: ${first.title}`);
    const reloaded = await browser.navigate({ direction: "reload" }); // (1)
    lines.push(`reload: ${reloaded.title}`);
    await browser.open({ url: new URL("/keys", site).href });
    const back = await browser.navigate({ direction: "back" }); // (2)
    lines.push(`open /keys, then back: on ${path(back.url)}`);
    const forward = await browser.navigate({ direction: "forward" });
    lines.push(`forward: on ${path(forward.url)}`);
    const nowhere = await browser.navigate({ direction: "forward" }); // (3)
    lines.push(`forward again, with nothing ahead: on ${path(nowhere.url)}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
