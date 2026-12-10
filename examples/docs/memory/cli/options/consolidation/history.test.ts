// receipt list and rollback list filter the stores by status, decision, review status, release and
// mode; --limit caps the rows; get prints one entry and exits 1 for an id that is not there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./history.ts";

const lines = (stdout: string) => stdout.trim().split("\n").filter(Boolean);

test("receipt and rollback history", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs } = await main();
  const [all, ready, pending, get, missing, rollbacks, rollback] = runs.slice(4);
  assert.equal(lines(all!.stdout).length, 2);
  assert.match(ready!.stdout, /ready\/apply/);
  assert.equal(lines(ready!.stdout).length, 1);
  assert.match(pending!.stdout, /held\/hold/);
  assert.equal(lines(pending!.stdout).length, 1);
  assert.match(get!.stdout, /^memory consolidation receipt memconrec_[0-9a-f]+: held\/hold/);
  assert.equal(missing!.status, 1);
  assert.match(missing!.stderr, /^Memory consolidation receipt not found: memconrec_missing/);
  assert.equal(lines(rollbacks!.stdout).length, 1);
  assert.match(rollback!.stdout, /: ready\/dry_run/);
});
