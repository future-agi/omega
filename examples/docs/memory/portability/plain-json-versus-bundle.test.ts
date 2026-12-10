// A plain JSON copy accepts the edit silently; parsing the edited sealed bundle returns no bundle
// and a failed verification.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./plain-json-versus-bundle.ts";

test("only the sealed bundle detects an edit", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plainRecords, parsed } = await main();
  assert.equal(plainRecords[0]!.content, "Invoices above 500000 USD need a second signature.");
  assert.equal(parsed.bundle, undefined);
  assert.equal(parsed.verification.ok, false);
  assert.deepEqual(
    parsed.verification.violations.map((violation) => violation.code),
    ["content_hash_mismatch", "entry_hash_mismatch", "bundle_hash_mismatch"]
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "plain JSON after the edit: Invoices above 500000 USD need a second signature.",
    "sealed bundle after the edit: ok=false"
  ]);
});
