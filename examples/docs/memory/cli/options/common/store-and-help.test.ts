// --store selects the store file (created on first write), the default store is separate and is not
// created by a read, --json prints the command's result as JSON, and --help opens no store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./store-and-help.ts";

test("--store, --json and --help", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, teamStore, defaultStore } = await main();
  assert.ok(runs.every((run) => run.status === 0));
  assert.equal(teamStore, true, "the put created team/memory.json");
  assert.equal(defaultStore, false, "reading the default store does not create it");

  const listed = JSON.parse(runs[1]!.stdout) as { store: string; count: number; records: Array<{ content: string }> };
  assert.equal(listed.store, "team/memory.json");
  assert.equal(listed.count, 1);
  // The default store is empty; a bare list still says whose records it would show.
  assert.equal(
    runs[2]!.stdout,
    "Listing records of ALL tenants (no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given).\n",
    "the default store is empty"
  );
  // --help is answered by the CLI's dispatcher before the memory command runs, so no store is opened.
  assert.match(runs[3]!.stdout, /^omega memory conflicts\n\n {2}omega memory conflicts \[--workspace-id ws\] \[--include-resolved\] \[--json\]\n/);
  assert.match(runs[3]!.stdout, /\nEvery public command: omega help --all\n$/);
});
