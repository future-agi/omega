// createPromptVersion and its options: the number, the timestamp, and the previous version.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./build.ts";

test("with no options a version is number 1; version and createdAt override the defaults", () => {
  const { first, imported } = main();

  assert.equal(first.version, 1);
  assert.match(first.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(imported.version, 7);
  assert.equal(imported.createdAt, "2026-09-01T00:00:00.000Z");
  assert.equal(imported.previousVersionId, first.id, "the previous version passed in is recorded");
  assert.equal(imported.fingerprint, first.fingerprint, "same content, same fingerprint");
  assert.notEqual(imported.id, first.id, "the id also hashes the version number");
});
