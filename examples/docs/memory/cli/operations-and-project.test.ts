// The operation log lists every write oldest first; --kind, the actor flags and the target flags
// filter it; --limit keeps the newest entries. The projection counts nodes, edges and a timeline,
// and --no-operations leaves the operations out of the timeline. An unknown --kind is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCliSession } from "./cli-session.ts";
import { main } from "./operations-and-project.ts";

const kinds = (stdout: string) => stdout.trim().split("\n").map((line) => line.split(" ")[1]);

test("filter the operation log and project the store", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  assert.ok(runs.every((run) => run.status === 0));

  assert.deepEqual(kinds(runs[4]!.stdout), ["record.put", "record.put", "block.create", "link.create"]);
  const newestPut = store.operations.filter((operation) => operation.kind === "record.put").at(-1);
  assert.equal(runs[5]!.stdout.trim().split(" ")[2], newestPut?.memoryId, "--limit 1 keeps the newest match");
  assert.deepEqual(kinds(runs[6]!.stdout), ["block.create"]);
  assert.deepEqual(kinds(runs[7]!.stdout), ["link.create"]);
  assert.deepEqual(kinds(runs[8]!.stdout), ["record.put"]);

  const full = /(\d+) nodes, (\d+) edges, (\d+) timeline items/.exec(runs[9]!.stdout);
  const trimmed = /(\d+) nodes, (\d+) edges, (\d+) timeline items/.exec(runs[10]!.stdout);
  assert.ok(full && trimmed);
  assert.equal(full[1], trimmed[1], "same nodes");
  assert.ok(Number(trimmed[3]) < Number(full[3]), "--no-operations drops the operations from the timeline");
});

test("an unknown operation kind is refused", () => {
  const cli = new MemoryCliSession();
  try {
    const refused = cli.run(["operations", "--kind", "record.edit"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /^Unsupported memory operation kind: record\.edit/);
  } finally {
    cli.dispose();
  }
});
