// browser_wait inputs against the fixture's /slow page: "Loading report" (#status) is replaced by
// "Report ready: 12 orders" (#ready) 800 ms after the page loads.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserWaitInput
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const inputs: OmegaBrowserWaitInput[] = [
    { text: "report ready" }, // (1)
    { text: "report ready", exact: true, timeoutMs: 1_500 }, // (2)
    { textGone: "Loading report" },
    { selector: "#status", state: "detached" },
    { selector: "#ready", timeoutMs: 300 }, // (3)
    { selector: "#ready", ms: 5_000 }, // (4)
    { ms: 200 },
    {}, // (5)
    { ms: 20_000 }
  ];
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/slow", site).href });
    for (const input of inputs) {
      await browser.navigate({ direction: "reload" }); // (6)
      const started = Date.now();
      const outcome = await browser.waitFor(input).then(
        (page) => {
          const took = Date.now() - started < 4_000 ? "under 4 s" : "4 s or more";
          return `${took}, page ends "${page.textPreview.split("\n").at(-1)}"`;
        },
        (error: Error) => `refused: ${error.message.split(/\n|; /)[0]}`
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
