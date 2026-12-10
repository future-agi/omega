// "/browser" on the customize page: the browser block the page shows parses to the policy it describes,
// and the browser refuses a denied origin even when the allow list names it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isBrowserUrlAllowed } from "@omega/browser-tools-provider";
import { main } from "./browser-config.ts";

const ALLOWED = ["https://docs.example.com", "https://api.example.com"];
const DENIED = ["https://ads.example.com", "*.tracker.example"];

test("the chat's config parser reads the page's browser block", async () => {
  const { config, policy, lines } = await main();
  assert.deepEqual(config.browser, { allowedOrigins: ALLOWED, deniedOrigins: DENIED, blockIpLiterals: true });
  assert.deepEqual(policy, { allowedOrigins: ALLOWED, deniedOrigins: DENIED, blockIpLiterals: true });
  assert.deepEqual(lines, [
    "  Allowed origins: https://docs.example.com, https://api.example.com",
    "  Denied origins: https://ads.example.com, *.tracker.example",
    "  IP literals: blocked"
  ]);
});

test("a denied origin is refused even when it is also allowed", async () => {
  const { policy } = await main();
  const rules = { deniedOrigins: policy.deniedOrigins, blockIpLiterals: policy.blockIpLiterals };
  const allowed = policy.allowedOrigins ?? [];
  assert.equal(isBrowserUrlAllowed("https://docs.example.com/guide", allowed, rules), true);
  assert.equal(isBrowserUrlAllowed("https://www.example.com/", allowed, rules), false, "not on the allow list");
  const alsoAllowed = [...allowed, "https://ads.example.com"];
  assert.equal(isBrowserUrlAllowed("https://ads.example.com/", alsoAllowed, {}), true, "allowed with no deny rules");
  assert.equal(isBrowserUrlAllowed("https://ads.example.com/", alsoAllowed, rules), false, "denied wins over allowed");
  assert.equal(isBrowserUrlAllowed("https://cdn.tracker.example/", undefined, rules), false, "*.tracker.example");
  assert.equal(isBrowserUrlAllowed("http://203.0.113.5/", undefined, rules), false, "blockIpLiterals");
});
