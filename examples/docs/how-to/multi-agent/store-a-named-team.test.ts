import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { NamedTeamRevisionConflictError, InMemoryNamedTeamStore } from "@omega/core";
import { createAndUpdate, createThroughTools, main, runStored, scope } from "./store-a-named-team.js";

const output = [
  "created revision: 1",
  "updated revision: 2",
  "stale update: named_team_revision_conflict (expected 1, found 2)",
  "run: completed, teamRevision 2",
  "pinned run: completed, teamRevision 1",
  "tool without approval: refused",
  "tool with approval: created",
];

if (process.argv.includes("--example")) {
  await main();
} else {
const { test } = await import("node:test");

test("main prints the documented result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
});

test("the documented replay command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/multi-agent/store-a-named-team.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("a stale update names both revisions and writes nothing", async () => {
  const store = new InMemoryNamedTeamStore();
  const { stale } = await createAndUpdate(store);
  assert.ok(stale instanceof NamedTeamRevisionConflictError);
  assert.equal(stale.expectedRevision, 1);
  assert.equal(stale.actualRevision, 2);
  assert.equal((await store.revisions(scope, "release-team")).length, 2);
  assert.equal((await store.get(scope, "release-team"))?.name, "Release team");
});

test("a run reports the revision it loaded, and a pinned run keeps revision 1", async () => {
  const store = new InMemoryNamedTeamStore();
  await createAndUpdate(store);
  assert.equal((await runStored(store)).teamRevision, "2");
  assert.equal((await runStored(store, 1)).teamRevision, "1");
});

test("tool writes change the store only after approval", async () => {
  const store = new InMemoryNamedTeamStore();
  assert.equal(await createThroughTools(store, false), false);
  assert.equal(await store.get(scope, "docs-team"), undefined);
  assert.equal(await createThroughTools(store, true), true);
  assert.deepEqual((await store.get(scope, "docs-team"))?.members.map((member) => member.id), ["writer"]);
});
}
