// How much of a page a tool result carries: text, HTML, controls, tables, the accessibility
// snapshot and the screenshot each have a cap. Smaller caps keep the model's context small; the
// result says when something was cut.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    maxTextChars: 500, // (1)
    maxHtmlChars: 500,
    maxAccessibilitySnapshotChars: 1_000,
    maxInteractiveControls: 2, // (2)
    maxVisibleTables: 1, // (3)
    maxVisibleTableRows: 5, // (4)
    maxVisibleTableColumns: 1,
    maxVisibleTableCellChars: 16, // (5)
    screenshot: true,
    screenshotFullPage: false,
    maxScreenshotBytes: 2_000 // (6)
  });
  try {
    const article = await browser.open({ url: new URL("/article", site).href });
    const html = await browser.snapshot({ action: "snapshot", includeHtml: true }); // (7)
    const reports = await browser.open({ url: new URL("/reports", site).href });
    const orders = await browser.open({ url: new URL("/orders", site).href });
    const controls = article.interactiveControls!;
    const tables = reports.visibleTables!;
    const cell = tables.items[0]!.rows[0]![0]!;
    const table = orders.visibleTables!.items[0]!;
    const lines = [
      `text: 500 characters, then "${article.textPreview.split("\n").at(-1)}"`,
      `html: 500 characters, then "${html.htmlPreview?.split("\n").at(-1)}"`,
      `accessibility snapshot cut: ${article.accessibilitySnapshotTruncated}`,
      `controls: ${controls.items.length} of ${controls.total} kept`,
      `tables: ${tables.items.length} of ${tables.total} listed, truncated: ${tables.truncated}`,
      `cell: "${cell}", ${cell.length} characters, cut: ${tables.items[0]!.cellTextTruncated}`,
      `table: ${table.rows.length} of ${table.totalRows} rows, ` +
        `${table.rows[0]!.length} of ${table.totalColumns} columns`,
      `screenshot sent: ${orders.screenshot !== undefined} ` +
        `(${orders.screenshotMediaOmissionReason})`
    ];
    for (const line of lines) console.log(line);
    return { article, html, reports, orders, lines };
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
