// `omega audit logs` lists and fetches entries from a ledger file, refuses a --store that does not
// exist with exit 2, refuses a --decision value other than allow or deny with exit 2, and verifies the chain.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as cliVersion } from "./cli.ts";
import { main } from "./audit-cli.ts";

test("list, get, a missing store, a misspelt decision and verify", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const runs = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 2, 2, 0]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "$ omega audit logs list --store audit-log.json --decision deny",
    "2026-09-25T09:00:00.000Z  DENY   agent:support  send network:post_webhook  [audit-000000000001-3ba919adf5e6]",
    "(exit code 0)",
    "$ omega audit logs list --store audit-log.json --resource document --json",
    "1 entry, with hash, previousHash and alg",
    "(exit code 0)",
    "$ omega audit logs get audit-000000000001-3ba919adf5e6 --store audit-log.json",
    "2026-09-25T09:00:00.000Z  DENY   agent:support  send network:post_webhook  [audit-000000000001-3ba919adf5e6]",
    "(exit code 0)",
    "$ omega audit logs list --store audit-lgo.json",
    "error: audit log store audit-lgo.json not found",
    "(exit code 2)",
    "$ omega audit logs list --store audit-log.json --decision denied",
    "error: --decision must be allow or deny (got denied)",
    "(exit code 2)",
    "$ omega audit logs verify --store audit-log.json",
    "chain ok: 2 entries",
    "(exit code 0)"
  ]);
  const json = JSON.parse(runs[1]!.stdout);
  assert.equal(json[0].alg, "sha256");
  assert.equal(typeof json[0].hash, "string");
});

test("the CLI helper runs the built CLI", async () => {
  assert.equal((await cliVersion()).status, 0);
});
