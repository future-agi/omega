import { expect, it, vi } from "vitest";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

vi.mock("playwright", () => {
  throw new SyntaxError("Unexpected end of input");
});

it("says in plain words that an installed Playwright does not load", async () => {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true });
  await expect(provider.open({ url: "about:blank" })).rejects.toThrow(
    /^Playwright, which the browser tools need, does not load\. Repair it with `npm i -g @future-agi\/omega`\. It is installed, but: .+/,
  );
});
