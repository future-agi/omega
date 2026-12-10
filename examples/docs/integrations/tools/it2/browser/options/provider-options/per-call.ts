// Per-call arguments: waitUntil and timeoutMs bound one page load, includeScreenshot overrides the
// provider's screenshot option for one result, and a snapshot's own caps replace the provider's for
// that result. The gallery page's only image takes 1.5 seconds to arrive.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, maxTextChars: 500 }); // (1)
  const gallery = (run: string) => new URL(`/gallery?run=${run}`, site).href;
  const seconds = (started: number) => ((Date.now() - started) / 1_000 >= 1.5 ? "after" : "before");
  const lines: string[] = [];
  try {
    await browser.open({ url: site }); // launch the browser first, so the timings below are page loads only
    let started = Date.now();
    await browser.open({ url: gallery("default") }); // (2)
    lines.push(`waitUntil omitted: returned ${seconds(started)} the image arrived`);
    started = Date.now();
    await browser.open({ url: gallery("load"), waitUntil: "load" }); // (3)
    lines.push(`waitUntil "load": returned ${seconds(started)} the image arrived`);
    const timedOut = await browser
      .open({ url: gallery("timeout"), waitUntil: "load", timeoutMs: 500 }) // (4)
      .then(() => "loaded", (error: Error) => error.message.split("\n")[0]);
    lines.push(`waitUntil "load", timeoutMs 500: ${timedOut}`);

    const plain = await browser.snapshot({ action: "snapshot" });
    const pictured = await browser.snapshot({ action: "snapshot", includeScreenshot: true }); // (5)
    lines.push(`screenshot: false, then includeScreenshot true: ${plain.screenshot !== undefined}, then ${pictured.screenshot !== undefined}`);

    await browser.open({ url: new URL("/article", site).href });
    const capped = await browser.snapshot({ action: "snapshot" });
    const wider = await browser.snapshot({ action: "snapshot", maxTextChars: 2_000 }); // (6)
    const kept = (text: string) => text.replace(/\n?\[omega truncated \d+ chars\]$/, "").length;
    lines.push(`text kept: ${kept(capped.textPreview)} by the provider's cap, ${kept(wider.textPreview)} with maxTextChars 2000`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
