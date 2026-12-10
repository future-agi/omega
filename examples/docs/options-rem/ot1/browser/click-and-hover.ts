// browser_click and browser_hover inputs against the fixture's /controls page, which puts the last
// thing that happened to it in its title.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browser = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false });
  const lines: string[] = [];
  const attempt = async (label: string, action: () => Promise<{ title: string }>) => {
    const outcome = await action().then(
      (page) => page.title, // (1)
      (error: Error) => `refused: ${error.message.split(/\n|\. /)[0]}`
    );
    lines.push(`${label}: ${outcome}`);
  };
  try {
    const page = await browser.open({ url: new URL("/controls", site).href });
    const tree = page.accessibilitySnapshot ?? "";
    const ref = /button "Ship" \[ref=(\w+)\]/.exec(tree)?.[1] ?? ""; // (2)
    await attempt(`ref ${ref}`, () => browser.click({ ref }));
    await attempt(`ref ${ref} again`, () => browser.click({ ref })); // (3)
    await attempt("selector button:first-of-type", () =>
      browser.click({ selector: "button:first-of-type" }));
    await attempt("text Save", () => browser.click({ text: "Save" }));
    await attempt("role button, name Ship", () => browser.click({ role: "button", name: "Ship" }));
    await attempt("text Save, button right", () =>
      browser.click({ text: "Save", button: "right" }));
    await attempt("x 450, y 150", () => browser.click({ x: 450, y: 150 })); // (4)
    await attempt("text Ship", () => browser.click({ text: "Ship" })); // (5)
    await attempt("text Refund, timeoutMs 500", () =>
      browser.click({ text: "Refund", timeoutMs: 500 })); // (6)
    await attempt("name Ship", () => browser.click({ name: "Ship" })); // (7)
    const before = await browser.snapshot({ action: "snapshot" });
    const after = await browser.hover({ text: "Account" }); // (8)
    const shown = (text: string) => (text.includes("Profile") ? "shown" : "hidden");
    lines.push(`hover text Account: menu ${shown(before.textPreview)}, ` +
      `then ${shown(after.textPreview)}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
