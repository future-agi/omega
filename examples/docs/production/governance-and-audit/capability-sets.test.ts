// capabilitySet grants only what it lists; capabilitiesFromAllowedTools grants what the tools declare;
// fullTrustCapabilitySet grants everything.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, SETS } from "./capability-sets.ts";

test("each builder allows and denies as documented", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "                              read_ticket   post_webhook  delete_ticket",
    "capabilitySet                 allow         deny          deny",
    "capabilitiesFromAllowedTools  allow         allow         deny",
    "fullTrustCapabilitySet        allow         allow         allow"
  ]);
});

test("the sets themselves: a closed list, the tools' union, and * on *", () => {
  const [closed, fromTools, full] = SETS.map(([, set]) => set);
  assert.deepEqual(closed, { capabilities: [{ surface: "document", grants: ["read"] }] });
  assert.deepEqual(fromTools, {
    capabilities: [
      { surface: "document", grants: ["read"] },
      { surface: "network", grants: ["send"] }
    ]
  });
  assert.deepEqual(full, { full: true, capabilities: [] });
});
