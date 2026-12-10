// browser_read_record against the fixture's /people list. A person's page lists Email and Employee ID
// in a definition list, Status in a table and Phone in a form field; /people/3's Status renders
// 1.5 seconds after the page loads.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  const path = (url: string) => new URL(url).pathname;
  try {
    await browser.open({ url: new URL("/people", site).href });
    const ada = await browser.readRecord({
      selector: "#person-1 a.name", // (1)
      fields: ["Email", "Employee ID", "Status", "Phone"] // (2)
    });
    lines.push(`selector: read ${path(ada.url)}: ${JSON.stringify(ada.fields)}`);
    lines.push(`  returned to the list: ${ada.returned}, now on ${path(browser.currentUrl())}`);
    const grace = await browser.readRecord({ href: "/people/2", fields: ["email:"] }); // (3)
    lines.push(`href /people/2: ${JSON.stringify(grace.fields)}`);
    const early = await browser.readRecord({ href: "/people/3", fields: ["Status"] });
    const settled = await browser.readRecord({
      href: "/people/3",
      fields: ["Status"],
      waitMs: 2_000 // (4)
    });
    lines.push(`href /people/3: ${JSON.stringify(early.fields)}; ` +
      `waitMs 2000: ${JSON.stringify(settled.fields)}`);
    const both = await browser
      .readRecord({ selector: "#person-1 a.name", href: "/people/1", fields: ["Email"] })
      .then(() => "read", (error: Error) => error.message);
    lines.push(`selector and href: ${both}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
