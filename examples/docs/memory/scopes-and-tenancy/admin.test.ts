// Without an identity list() spans every tenant; with one it applies the recall law, as the filter does
// (which keeps global records); a delete as another tenant keeps the record, and so does a tenant's delete
// of a global record it sees; offboarding selects a tenant's own records by its id before deletion.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./admin.ts";

test("raw list, list as a tenant, refused cross-tenant and shared deletes, and a tenant-scoped offboarding", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "list():          Acme refund policy. | Globex refund policy. | Alice wants email. | Support hours are 09:00 to 17:00 UTC.",
    "list as acme:    Acme refund policy. | Support hours are 09:00 to 17:00 UTC.",
    "same rule, held: Acme refund policy. | Support hours are 09:00 to 17:00 UTC.",
    "globex deletes acme's policy: false",
    "acme deletes the global hours: false",
    "after offboarding acme: Globex refund policy. | Support hours are 09:00 to 17:00 UTC."
  ]);
});
