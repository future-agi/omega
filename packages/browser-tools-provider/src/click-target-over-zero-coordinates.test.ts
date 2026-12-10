import { describe, expect, it } from "vitest";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

// Some models fill every optional field of a tool schema with a default, so a click that names a
// button also arrives with x:0, y:0. The named target must win; the pointer at 0,0 clicks nothing.
describe.runIf(process.env.OMEGA_BROWSER_TOOLS_REAL === "1")("browser_click with a target and default coordinates", () => {
  const page = "data:text/html,<title>Zero</title><button onclick=\"document.title='clicked'\">Send</button>";
  it.each([
    ["selector", { selector: "button" }],
    ["text", { text: "Send" }],
    ["role and name", { role: "button", name: "Send" }]
  ])("clicks the %s target, not the point 0,0", async (_label, target) => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, confirmConsequential: async () => true });
    try {
      await provider.open({ url: page });
      const result = await provider.click({ ...target, x: 0, y: 0, includeScreenshot: false });
      expect(result.title).toBe("clicked");
    } finally {
      await provider.close();
    }
  });
  it("still clicks coordinates when nothing else names a target", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, confirmConsequential: async () => true });
    try {
      await provider.open({ url: "data:text/html,<title>Pt</title><body style='margin:0'><div style='width:100px;height:100px' onclick=\"document.title='hit'\"></div></body>" });
      expect((await provider.click({ x: 10, y: 10, includeScreenshot: false })).title).toBe("hit");
    } finally {
      await provider.close();
    }
  });
});
