// A user record reaches only its owner, an org record only its org, and a query naming no owner gets
// no user records at all; list() without an identity applies no tenant gate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tenant-isolation.ts";

test("each search sees exactly what its tenant ids open", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'alice, user scope:     ["Alice likes Python."]',
    'acme, org scope:       ["Acme writes new services in Python."]',
    "acme, user scope:      []",
    "globex, org scope:     []",
    'list("user") owners:  ["alice","bob"]'
  ]);
});
