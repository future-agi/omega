// snapshot() options against the fixture's /ledger page, a table of 150 rows.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const ledger = new URL("/ledger", site).href;
  const rows = (page: { visibleTables?: { items: { rows: unknown[] }[] } }) =>
    page.visibleTables?.items[0]?.rows.length;
  const lines: string[] = [];
  try {
    const opened = await browser.open({ url: ledger });
    lines.push(`open: action ${opened.action}, ${rows(opened)} rows, ` +
      `accessibility tree ${opened.accessibilitySnapshot !== undefined}`);
    const wide = await browser.snapshot({
      action: "snapshot", // (1)
      maxVisibleTableRows: 150, // (2)
      includeAccessibilitySnapshot: false, // (3)
      trackSemanticProgress: false // (4)
    });
    lines.push(`snapshot: action ${wide.action}, ${rows(wide)} rows, ` +
      `accessibility tree ${wide.accessibilitySnapshot !== undefined}`);
    for (let poll = 1; poll <= 3; poll += 1) {
      const quiet = await browser.snapshot({ action: "snapshot", trackSemanticProgress: false });
      lines.push(`untracked snapshot ${poll}: progressGuard ${quiet.progressGuard !== undefined}`);
    }
    const first = await browser.snapshot({ action: "snapshot" });
    const second = await browser.snapshot({ action: "snapshot" }); // (5)
    lines.push(`tracked snapshots: progressGuard ${first.progressGuard !== undefined}, ` +
      `then ${second.progressGuard?.status}`);
    const reopened = await browser
      .open({ url: ledger }) // (6)
      .then(() => "opened", (error: Error) => error.message.split(". ")[0]);
    lines.push(`open the same URL: ${reopened}`);
    const detailed = await browser.snapshot({
      action: "snapshot",
      includeHtml: true, // (7)
      maxHtmlChars: 600,
      maxAccessibilityChars: 1_000,
      includeScreenshot: true,
      screenshotDetail: "high" // (8)
    });
    const kept = (text = "") => text.replace(/\n\[omega truncated \d+ chars\]$/, "").length;
    lines.push(`html kept: ${kept(detailed.htmlPreview)} chars; ` +
      `accessibility tree cut: ${detailed.accessibilitySnapshotTruncated}`);
    lines.push(`screenshot: ${detailed.screenshotMimeType}, ` +
      `requested detail ${detailed.screenshotRequestedDetail}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
