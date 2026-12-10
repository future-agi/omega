// The Playwright MCP server against a real headless browser. The live test needs the network (npx
// downloads @playwright/mcp) and Playwright's browser, so it runs only when you ask for it:
//
//   npx -y @playwright/mcp@0.0.83 install-browser chrome-for-testing
//   OMEGA_LIVE_MCP=1 node --import tsx --import ./examples/docs/_shared/preload.ts --test \
//     examples/docs/integrations/tools/it1/mcp/reference/playwright.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, PLAYWRIGHT } from "./playwright.ts";

test("the page's command pins the server version and keeps the browser headless and isolated", () => {
  assert.deepEqual(PLAYWRIGHT, ["-y", "@playwright/mcp@0.0.83", "--headless", "--isolated", "--browser", "chromium"]);
});

test("live: navigate, snapshot and click in a real browser", { skip: process.env.OMEGA_LIVE_MCP !== "1" && "set OMEGA_LIVE_MCP=1" }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  const lines = log.mock.calls.map((call) => call.arguments[0]);
  // @playwright/mcp@0.0.83 offers 25 tools; the page shows that count.
  assert.equal(lines[0], "tools: 25, including browser_navigate, browser_snapshot, browser_click");
  assert.equal(lines[1], 'before: - paragraph [ref=e3]: "Status: packed"');
  assert.equal(result.ref, "e4");
  assert.equal(lines[2], 'clicked ref e4; after: - paragraph [ref=e3]: "Status: shipped"');
});
