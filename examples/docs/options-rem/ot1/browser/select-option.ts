// browser_select against the fixture's /form page, whose Country dropdown puts the chosen value
// in the page title.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type OmegaBrowserSelectInput
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const selector = "select[name=country]"; // (1)
  const inputs: OmegaBrowserSelectInput[] = [
    { selector, label: "Netherlands" }, // (2)
    { selector, value: "us" },
    { selector, value: "nl", label: "United States" }, // (3)
    { selector }, // (4)
    { selector, value: "de", timeoutMs: 500 } // (5)
  ];
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/form", site).href });
    for (const input of inputs) {
      const outcome = await browser.selectOption(input).then(
        (page) => page.title,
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
