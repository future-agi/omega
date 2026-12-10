// startScreencast's handlers.onDownload, while a click downloads a file. The fixture's
// /files page links to /orders.csv, which the server sends as an attachment, and /downloads says
// how many times the server sent it.
import {
  createOmegaPlaywrightBrowserToolsProvider,
  type TakeoverDownload
} from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const heard: TakeoverDownload[] = [];
  try {
    await browser.open({ url: new URL("/files", site).href });
    await browser.startScreencast({
      onFrame: () => {},
      handlers: { onDownload: (info) => heard.push(info) } // (1)
    });
    await browser.click({ text: "Download orders" }); // (2)
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await browser.stopScreencast();
    const sent = await browser.open({ url: new URL("/downloads", site).href }); // (3)
    const begin = heard.find((info) => info.state === "begin");
    const lines = [
      `server: ${sent.textPreview}`,
      `onDownload: ${heard[0]?.state} ${begin?.filename}, last ${heard.at(-1)?.state}` // (4)
    ];
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
