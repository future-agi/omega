// browser_links against the fixture's /people page, whose admin menu is hidden until opened and
// whose Billing link carries a token in its query string.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  const describe = (links: { label: string; href: string; hidden: boolean }[]) =>
    links.map((link) =>
      `${link.label} ${new URL(link.href).pathname}${link.hidden ? " (hidden)" : ""}`);
  try {
    await browser.open({ url: new URL("/people", site).href });
    const all = await browser.siteLinks({}); // (1)
    lines.push(`all: ${all.returned} of ${all.totalAnchors} anchors, truncated ${all.truncated}`);
    lines.push(...describe(all.links).map((link) => `  ${link}`));
    const admin = await browser.siteLinks({ containsAny: ["admin"] }); // (2)
    lines.push(`containsAny ["admin"]: ${describe(admin.links).join(", ")}`);
    const shown = await browser.siteLinks({ containsAny: ["admin"], includeHidden: false }); // (3)
    lines.push(`containsAny ["admin"], includeHidden false: ${shown.returned} links`);
    const first = await browser.siteLinks({ maxLinks: 2 }); // (4)
    lines.push(`maxLinks 2: ${describe(first.links).join(", ")}; truncated ${first.truncated}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
