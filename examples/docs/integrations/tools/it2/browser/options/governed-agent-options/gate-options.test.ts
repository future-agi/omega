// trustedTools: [] removes browser_snapshot's pass, the extra authorizer refuses a click the domain
// gate would allow, id, name and instructions reach the agent spec, and run() replaces a caller's
// approveTool with the gate's own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createGovernedBrowserAgent } from "@omega/browser-tools-provider";
import { MODELS } from "../../../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { startFixtureSite } from "../../fixture-site.ts";
import { main as noKey } from "./gate-options-no-key.ts";
import { main } from "./gate-options.ts";

test("trustedTools and extraAuthorizer narrow what the agent may do", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await noKey();
  assert.deepEqual(result.lines, [
    "agent: order-reader (Order reader)",
    "browser_open: ran",
    "browser_click: refused (this run may read pages but not click)",
    "browser_snapshot: refused ('browser_snapshot' is not a governed browser action)"
  ]);
  assert.match(
    requests[0]!.view.system,
    /Read the order page and answer in one sentence\. Do not change anything\./,
    "instructions reach the model as the system prompt"
  );
  assert.equal(typeof main, "function");
});

test("run() replaces an approveTool the caller passes: an off-list open is still refused", async () => {
  const site = await startFixtureSite();
  const offList = "https://tracking.example.net/1042";
  const agent = createGovernedBrowserAgent({
    model: MODELS.openai,
    allowedDomains: [new URL(site.url).hostname],
    browser: { allowedOrigins: [new URL(site.url).origin], screenshot: false }
  });
  try {
    const { result } = await withReplay(
      {
        exchanges: [
          replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "browser_open", arguments: { url: offList } }] }),
          replyExchange(MODELS.openai, { id: "02", text: "I cannot open that site." })
        ]
      },
      () => agent.run("Track order 1042.", { approveTool: () => ({ approved: true }) })
    );
    assert.equal(result.toolResults[0]!.ok, false);
    assert.match(String(result.toolResults[0]!.error), /navigation blocked: 'tracking\.example\.net' is not on the allow-list/);
  } finally {
    await agent.close();
    await site.close();
  }
});
