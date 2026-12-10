// The keyed ledger reports every edit; the unkeyed one catches only an edit that leaves its hash
// stale. A shortened ledger and a missing anchor are breaks only when there is a key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tamper.ts";

test("keyed versus unkeyed, attack by attack", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const rows = await main();
  assert.deepEqual(rows, [
    { attack: "flip a deny to allow", keyed: "hash_mismatch", unkeyed: "hash_mismatch" },
    { attack: "flip it and re-hash every entry", keyed: "hash_mismatch", unkeyed: "verifies" },
    { attack: "drop the newest entry", keyed: "length_anchor_mismatch", unkeyed: "verifies" },
    { attack: "delete the anchor file", keyed: "length_anchor_mismatch", unkeyed: "verifies" }
  ]);
  assert.equal(log.mock.calls.length, 4);
});
