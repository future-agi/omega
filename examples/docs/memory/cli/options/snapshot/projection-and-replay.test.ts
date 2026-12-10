// --scope (and the tenant ids) narrow what a snapshot carries; --no-operations leaves the log out;
// --label and --metadata travel on the bundle. Replay recalls from the bundle under the tenant the
// query names, adds a shared block with --shared-block-id, and filters by --kind.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./projection-and-replay.ts";

interface Bundle { records: Array<{ scope: string }>; blocks: unknown[]; operations: unknown[]; metadata?: Record<string, unknown>; snapshot: { label?: string } }

test("projection and replay flags", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, full, acme } = await main();
  const shown = runs.slice(3);
  assert.ok(shown.every((run) => run.status === 0));

  const whole = full as unknown as Bundle;
  const scoped = acme as unknown as Bundle;
  assert.equal(whole.records.length, 2);
  assert.ok(whole.operations.length > 0);
  assert.deepEqual(scoped.records.map((record) => record.scope), ["workspace"], "--scope workspace");
  assert.equal(scoped.blocks.length, 1);
  assert.deepEqual(scoped.operations, [], "--no-operations");
  assert.equal(scoped.snapshot.label, "acme-only");
  assert.deepEqual(scoped.metadata, { ticket: "OPS-11" });

  assert.match(shown[2]!.stdout, /\+0 -1 ~0 unchanged 2/);
  assert.match(shown[3]!.stdout, /review_required \(high\); 1 pending gates/);
  assert.doesNotMatch(shown[4]!.stdout, /Shared core memory/);
  assert.match(shown[5]!.stdout, /Shared core memory:\n- \[block:memblock_[0-9a-f-]+\] \[workspace\/tone\]/);
  assert.match(shown[6]!.stdout, /\[user\] t=\S+ recorded-at=\S+ Prefers metric units\./);
  assert.match(shown[7]!.stdout, /^No replay context assembled\./, "--kind semantic excludes the preference");
  assert.match(shown[8]!.stdout, /created \(2 records, 1 blocks\)/, "--namespace narrows blocks only");
});
