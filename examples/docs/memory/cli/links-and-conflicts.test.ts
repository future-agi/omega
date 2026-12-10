// A contradicts link opens a contradiction and an updates link a supersession. The policy review
// asks for review by default and blocks under --strict. Resolving deletes the link and logs the
// action, reason and reviewer on the link.delete operation; neither record changes. An action that
// does not fit the conflict kind is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";
import { main } from "./links-and-conflicts.ts";

test("contradiction, policy, resolution, supersession", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  const statuses = runs.map((run) => run.status);
  assert.deepEqual(statuses, [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);

  assert.match(runs[4]!.stdout, /^memory conflicts: 1 open \(1 contradictions, 0 updates\)/);
  assert.match(runs[5]!.stdout, /^memory conflict policy: review_required \(high\); 2 pending gates, 0 failed gates/);
  assert.match(runs[6]!.stdout, /^memory conflict policy: blocked \(critical\); 0 pending gates, 2 failed gates/);
  assert.match(runs[7]!.stderr, /^Action superseded is not valid for contradiction\./);
  assert.match(runs[12]!.stdout, /1 open \(0 contradictions, 1 updates\)\n.* supersession\/warning /);

  // Resolution never touches the records: all three are still stored.
  assert.equal(store.records.length, 3);
  assert.equal(store.links.length, 0, "both conflict links and the supports link are deleted");

  const deletes = store.operations.filter((operation) => operation.kind === "link.delete");
  const resolution = (deletes[0]?.metadata as { conflictResolution: Record<string, unknown> }).conflictResolution;
  assert.equal(resolution.action, "accept_target");
  assert.equal(resolution.kind, "contradiction");
  assert.equal(resolution.reason, "Finance confirmed 50000");
  assert.equal(resolution.reviewerId, "dana");
  assert.equal(deletes[0]?.actorUserId, "dana", "--reviewer is also the operation's actor");

  const created = store.operations.find((operation) => operation.kind === "link.create" && (operation.after as { kind: string }).kind === "supports");
  assert.equal((created?.after as { weight: number }).weight, 0.5);
  const first = store.operations.find((operation) => operation.kind === "link.create");
  assert.equal((first?.after as { label: string }).label, "threshold");
});

test("--include-resolved lists links that carry a resolution time", () => {
  const cli = new MemoryCliSession();
  try {
    const acme = ["--importance", "0.5", "--workspace-id", "acme"];
    cli.run(["put", "--content", "Office opens at 8.", ...acme]);
    cli.run(["put", "--content", "Office opens at 9.", ...acme]);
    cli.run([
      "link", "create", "--source-id", "{mem_2}", "--target-id", "{mem_1}", "--kind", "contradicts",
      "--metadata", '{"resolvedAt":"2026-03-01T00:00:00.000Z"}'
    ]);
    assert.match(cli.run(["conflicts"]).stdout, /^memory conflicts: 0 open/);
    assert.match(cli.run(["conflicts", "--include-resolved"]).stdout, /^memory conflicts: 1 open \(1 contradictions/);
    assert.equal(cli.run(["link", "create", "--source-id", "{mem_1}", "--target-id", "{mem_2}", "--kind", "blocks"]).status, 1);
    assert.equal(cli.readJson<StoreFile>().links.length, 1);
  } finally {
    cli.dispose();
  }
});
