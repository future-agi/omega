// The two gate builders in front of tools you choose: a tool added to trustedTools runs, a tool
// outside the policy is refused before it runs, and an open is still checked against the list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createBrowserApprovalHandler, createBrowserDomainAllowlistAuthorizer } from "@omega/browser-tools-provider";
import { withReplay } from "@omega/core/testing";
import { startFixtureSite } from "../../fixture-site.ts";
import { OFF_LIST, OFFERED, main as noKey, recorded } from "./own-tools-no-key.ts";
import { main } from "./own-tools.ts";

test("browser_links runs, browser_fill_form and an off-list open are refused before they run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, site } = await noKey();

  assert.deepEqual(requests[0]!.view.tools, OFFERED);
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [
    ["browser_open", true],
    ["browser_links", true],
    ["browser_fill_form", false],
    ["browser_open", false]
  ]);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0]).replace(/127\.0\.0\.1:\d+/, "127.0.0.1:<port>")), [
    "browser_open: ran",
    "browser_links: ran",
    "browser_fill_form: refused ('browser_fill_form' is not a governed browser action)",
    `browser_open: refused (navigation blocked: '${new URL(OFF_LIST).hostname}' is not on the allow-list [127.0.0.1])`
  ]);
  for (const n of [3, 4]) {
    assert.match(requests[n]!.view.toolResults.at(-1)!.output, /^\{"approval":"rejected"/, "the approval gate refused it");
  }
  assert.deepEqual(site.requests, ["/"], "the form was never submitted and the off-list site never reached");
});

test("the two builders give the same verdict for the same call", async () => {
  const gate = { allowedDomains: ["example.com"], currentUrl: () => "https://example.com/", trustedTools: ["browser_links"] };
  const approve = createBrowserApprovalHandler(gate);
  const authorizer = createBrowserDomainAllowlistAuthorizer(gate);
  for (const [toolName, args] of [
    ["browser_links", {}],
    ["browser_snapshot", {}],
    ["browser_open", { url: "https://example.net/" }],
    ["browser_click", { selector: "#buy" }]
  ] as const) {
    const approval = await approve({ toolName, arguments: args } as never, {} as never);
    const lease = await authorizer.authorize({ toolName, arguments: args } as never);
    assert.equal(approval.approved, lease.allowed, toolName);
  }
});

test("main runs against a site started by the caller", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startFixtureSite();
  try {
    const { result } = await withReplay({ exchanges: recorded(site.url) }, () => main(site.url));
    assert.equal(result.toolResults.filter((r) => r.ok).length, 2);
  } finally {
    await site.close();
  }
});
