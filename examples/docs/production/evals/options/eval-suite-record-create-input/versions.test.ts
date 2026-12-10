// What each EvalSuiteRecordCreateInput field and EvalSuiteRecordFilter field does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryEvalRegistry, evalSuite } from "@omega/core";
import { main } from "./versions.ts";

test("versions follow content; ids, tags and links are stored as given", async () => {
  const { v1, unchanged, v2, v3, eu, branch, latest, smoke, lastTwo, everyTag } = await main();
  assert.deepEqual([v1.suiteId, v1.version, v1.authorId, v1.tags, v1.metadata], ["order-desk", 1, "qa", ["orders", "smoke"], { owner: "support" }]);
  // Saving the same content again returns the stored version, untouched.
  assert.equal(unchanged, v1);
  // New content is a new version that points back at the one before it.
  assert.deepEqual([v2.version, v2.previousVersionId], [2, v1.id]);
  assert.notEqual(v2.fingerprint, v1.fingerprint);
  // forceNewVersion saves identical content as a new version.
  assert.deepEqual([v3.version, v3.fingerprint], [3, v2.fingerprint]);
  // suiteId files the suite under another, normalized id, starting again at version 1.
  assert.deepEqual([eu.suiteId, eu.version, eu.previousVersionId], ["order-desk-eu", 1, undefined]);
  assert.deepEqual([branch.version, branch.previousVersionId], [2, v1.id]);
  assert.equal(latest?.id, v3.id);
  // Filters: a tag, the last n versions of one suite, every one of several tags.
  assert.deepEqual(smoke.map((r) => r.id), [v1.id]);
  assert.deepEqual(lastTwo.map((r) => r.version), [2, 3]);
  assert.deepEqual(everyTag.map((r) => r.id), [v1.id]);
});

test("an invalid suite is refused before anything is saved", async () => {
  const registry = new InMemoryEvalRegistry();
  const suite = { ...evalSuite({ name: "Empty" }), cases: [] };
  await assert.rejects(registry.saveSuite({ suite }), /EvalSuite requires at least one case\./);
  assert.deepEqual(await registry.listSuites(), []);
});
