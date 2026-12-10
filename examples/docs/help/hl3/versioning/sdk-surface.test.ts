// sdk-surface.ts compares the pinned list with what @omega/sdk really exports, the check the SDK's
// own surface test makes. The versioning page names these exports as the SDK's surface.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sdk-surface.ts";

test("the pinned list and the package's value exports are the same 21 names", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.same, true);
  assert.equal(result.pinned.length, 21);
  assert.equal(log.mock.calls[0]?.arguments[0], "pinned: 21, exported: 21, same: true");
  for (const name of ["runAgent", "createOmega", "agent", "tool", "defineHarness"]) {
    assert.ok((result.pinned as readonly string[]).includes(name), `${name} is pinned`);
  }
  // The deps-first harness functions are methods of the started harness, not SDK exports.
  for (const name of ["defineAgentProcess", "defineSociety", "runGovernedCommand", "defineMemoryView"]) {
    assert.ok(!(result.pinned as readonly string[]).includes(name), `${name} is not pinned`);
  }
  // The hosted-server client is internal (@omega/managed-client), so neither list carries it.
  for (const name of ["OmegaClient", "OmegaApiError", "isOmegaApiError"]) {
    assert.ok(!(result.exported as readonly string[]).includes(name), `${name} is not exported`);
  }
});
