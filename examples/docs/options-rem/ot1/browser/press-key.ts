// browser_press_key against the fixture's /keys page, which puts each key press in its title.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  try {
    await browser.open({ url: new URL("/keys", site).href });
    for (const key of ["Escape", "Control+a", "Shift+ArrowDown", "Esc"]) { // (1)
      const outcome = await browser.pressKey({ key }).then(
        (page) => page.title,
        (error: Error) => `refused: ${error.message.split("\n")[0]}` // (2)
      );
      lines.push(`key ${key}: ${outcome}`);
    }
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
