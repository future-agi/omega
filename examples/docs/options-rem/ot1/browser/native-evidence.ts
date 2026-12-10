// captureNativeEvidence options against the fixture's /dashboard page, which logs three console
// messages (one mentions a token) and fetches /api/orders?key=secret-1 and /api/stock.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const dashboard = new URL("/dashboard", site).href;
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  const kept = (stream: { records: readonly unknown[]; droppedRecords: number }) =>
    `${stream.records.length} kept, ${stream.droppedRecords} dropped`;
  try {
    browser.bindSession("task-7"); // (1)
    await browser.open({ url: dashboard });
    await browser.waitFor({ text: "Ready" });
    const full = await browser.captureNativeEvidence(); // (2)
    lines.push(`console: ${full.console.records.map((r) => `${r.type} "${r.text}"`).join("; ")}`);
    const paths = new Set(
      full.network.records.map((r) => `${r.resourceType} ${new URL(r.url).pathname}`)
    );
    lines.push(`network: ${full.network.records.length} records for ${[...paths].join(", ")}`);
    lines.push(`query strings kept: ${full.network.records.some((r) => r.url.includes("?"))}`);
    const small = await browser.captureNativeEvidence({
      maxConsoleRecords: 1, // (3)
      maxNetworkRecords: 2,
      maxAccessibilitySnapshotBytes: 40
    });
    lines.push(`maxConsoleRecords 1: ${kept(small.console)}`);
    lines.push(`maxNetworkRecords 2: ${kept(small.network)}`);
    lines.push(`maxAccessibilitySnapshotBytes 40: ${small.accessibilitySnapshotBytes} bytes, ` +
      `truncated ${small.accessibilitySnapshotTruncated}`);
    const tight = await browser.captureNativeEvidence({ maxDiagnosticChars: 150 }); // (4)
    lines.push(`maxDiagnosticChars 150: console ${kept(tight.console)}, ` +
      `network ${kept(tight.network)}`);
    const tiny = await browser
      .captureNativeEvidence({ maxScreenshotBytes: 1_000 }) // (5)
      .then(() => "captured", (error: Error) => error.message);
    lines.push(`maxScreenshotBytes 1000: ${tiny}`);
  } finally {
    await browser.close();
  }
  const unbound = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  try {
    await unbound.open({ url: dashboard });
    unbound.bindSession("task-8"); // (6)
    const late = await unbound
      .captureNativeEvidence()
      .then(() => "captured", (error: Error) => error.message);
    lines.push(`bound after the first page: ${late}`);
  } finally {
    await unbound.close();
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
