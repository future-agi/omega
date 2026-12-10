// browser_scroll inputs against the fixture's /feed page: ten 400 px posts and a footer. The page
// puts its scroll position in its title.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserScrollInput
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const inputs: OmegaBrowserScrollInput[] = [
    {}, // (1)
    { direction: "down", amount: 250 },
    { direction: "up", amount: 100 },
    { direction: "bottom" },
    { direction: "top" },
    { selector: "#item-5", direction: "top" }, // (2)
    { selector: "p" } // (3)
  ];
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/feed", site).href });
    for (const input of inputs) {
      const outcome = await browser.scroll(input).then(
        async () => (await browser.waitFor({ ms: 300 })).title, // (4)
        (error: Error) => `refused: ${error.message.split("; ")[0]}`
      );
      lines.push(`${JSON.stringify(input)}: ${outcome}`);
    }
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
