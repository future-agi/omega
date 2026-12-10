// browser_fill_form against the fixture's /form checkout page, which submits to /submitted and
// prints the fields it received. Its submit button is named "Place order", so the call is consequential
// and the provider asks the host's approver once before anything is filled.
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const asked: string[] = [];
  const browser = createOmegaPlaywrightBrowserToolsProvider({
    screenshot: false,
    confirmConsequential: ({ tool, reason }) => { // (1)
      asked.push(`${tool}: ${reason}`);
      return true;
    }
  });
  const lines: string[] = [];
  const refused = (error: Error) => `refused: ${error.message.split("; ")[0]}`;
  try {
    await browser.open({ url: new URL("/form", site).href });
    const missing = await browser
      .fillForm({ fields: [{ label: "Phone", type: "text", value: "555 0100" }] }) // (2)
      .then(() => "filled", refused);
    lines.push(`label Phone: ${missing}`);
    const unknown = await browser
      .fillForm({
        fields: [{ label: "Country", type: "select", value: "Germany" }], // (3)
        timeoutMs: 1_000
      })
      .then(() => "filled", refused);
    lines.push(`Country "Germany", timeoutMs 1000: ${unknown}`);
    const placed = await browser.fillForm({
      fields: [
        { label: "Name", type: "text", value: "Ada" },
        { label: "Country", type: "select", value: "nl", selectBy: "value" }, // (4)
        { label: "Gift wrap", type: "checkbox", value: true },
        { label: "Express", type: "radio", value: true } // (5)
      ],
      submit: { role: "button", name: "Place order" } // (6)
    });
    const received = placed.textPreview.split("\n").at(-1);
    lines.push(`four fields, then submit: ${placed.title}: ${received}`);
    lines.push(`approver asked ${asked.length} time: ${asked[0]}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
