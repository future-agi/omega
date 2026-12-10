// browser_type inputs against the fixture's /controls page. The Note field starts as "draft" and puts
// its value in the page title on every edit; the Search field submits to /search.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/controls", site).href });
    const kept = await browser.type({ label: "Note", text: "v2 ", clear: false }); // (1)
    lines.push(`label Note, clear false: ${kept.title}`);
    const replaced = await browser.type({ label: "Note", text: "final" }); // (2)
    lines.push(`label Note: ${replaced.title}`);
    const byRole = await browser.type({ role: "textbox", name: "Note", text: "by role" });
    lines.push(`role textbox, name Note: ${byRole.title}`);
    for (const input of [{ role: "textbox", text: "x" }, { label: "Phone", text: "x" }]) {
      const error = await browser.type(input).then(() => "typed", (e: Error) => e.message);
      lines.push(`${JSON.stringify(input)}: ${error.split(/\. |\n/)[0]}`); // (3)
    }
    const results = await browser.type({ label: "Search", text: "shoes", pressEnter: true }); // (4)
    lines.push(`label Search, pressEnter: ${results.title} at ${new URL(results.url).pathname}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
