// --content-file stores the file's text exactly (trailing newline included), and "-" reads stdin;
// --kind sets the kind and refuses an unknown one; --tag and --tags add up; --user-id is --owner-id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./content-and-tags.ts";

test("content, kind, tags and a user-scoped record", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 1, 0]);
  assert.match(runs[3]!.stderr, /^Unsupported memory kind: habit/);

  const [file, piped, prefers] = store.records;
  assert.equal(file?.content, "Deploy freeze starts Friday.\n", "the file's text, newline included");
  assert.equal(piped?.content, "Refunds need a ticket id.\n", "stdin, newline included");
  assert.equal(prefers?.scope, "user");
  assert.equal(prefers?.ownerId, "ada");
  assert.equal(prefers?.kind, "preference");
  assert.deepEqual(prefers?.tags, ["units", "style", "locale"]);
  assert.equal(store.records.length, 3);
});
