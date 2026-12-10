// A bundle verifies offline; one edited character fails three layers of the seal and names the
// entry; import refuses the edited bundle and replays the original with new record ids.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./export-and-verify.ts";

test("export, verify, tamper, refuse, import", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "portable-memory verify: OK (2 entries, 0 violation(s))",
    "tampered: ok=false",
    "  content_hash_mismatch (entry 0)",
    "  entry_hash_mismatch (entry 0)",
    "  bundle_hash_mismatch",
    "import tampered: refused=true imported=0",
    "import original: refused=false imported=2"
  ]);

  // The bundle carries the store's operation log (two record.put operations) and its manifest.
  assert.equal(result.bundle.protocol, "omega-portable-memory/v1");
  assert.equal(result.bundle.manifest.exporterId, "ops@acme.example");
  assert.equal(result.bundle.manifest.recordCount, 2);
  assert.deepEqual(result.bundle.manifest.scopes, ["workspace"]);
  assert.deepEqual(result.bundle.operations.map((operation) => operation.kind), ["record.put", "record.put"]);

  // The refused import wrote nothing; the accepted one wrote both records under new ids.
  assert.equal(result.target.length, 2);
  const exportedIds = new Set(result.bundle.entries.map((entry) => entry.recordId));
  assert.ok(result.target.every((record) => !exportedIds.has(record.id)));
  assert.deepEqual(
    result.target.map((record) => record.content).sort(),
    result.bundle.entries.map((entry) => entry.record.content).sort()
  );
});
