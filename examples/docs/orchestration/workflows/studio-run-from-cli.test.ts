// The "Run it in Studio" CLI read: an omega dev run is in .omega/studio/studio.sqlite, not in the default run store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEV_STORE, main } from "./studio-run-from-cli.ts";

test("omega workflow list and get read an omega dev run with --run-store, and the default store has none", { timeout: 90_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const { plain, list, get, runId } = await main();
  assert.match(plain, /^Workflow run store: \.omega\/workflow-runs\.json\nRuns: 0/);
  assert.match(list, new RegExp(`Workflow run store: ${DEV_STORE.replaceAll(".", "\\.")}\\nRuns: 1`));
  assert.match(list, new RegExp(`${runId} waiting workflow=refund-with-a-check`));
  assert.match(list, /Waiting for an answer to refund:interrupt:0: Refund 40 USD for A-1042\?/);
  assert.match(get, /Status: waiting/);
  assert.match(get, /Store: \.omega\/studio\/studio\.sqlite/);
});
