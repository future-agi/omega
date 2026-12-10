// What each WorkflowEvalSuiteRecordCreateInput and WorkflowEvalSuiteRecordFilter field does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryEvalRegistry, type WorkflowEvalSuite } from "@omega/core";
import { main } from "./versions.ts";

test("versions follow content; ids, tags and links are stored as given", async () => {
  const { v1, unchanged, v2, v3, eu, branch, latest } = await main();
  assert.deepEqual(
    [v1.suiteId, v1.version, v1.authorId, v1.tags, v1.metadata, v1.name],
    ["reply-flow", 1, "qa", ["support", "smoke"], { owner: "support" }, "Reply flow"]
  );
  assert.match(v1.id, /^wfevalsuite_[0-9a-f]{16}$/);
  // The same content again returns version 1 untouched: the new tags are dropped.
  assert.equal(unchanged, v1);
  assert.deepEqual(unchanged.tags, ["support", "smoke"]);
  // New content is version 2, linked to version 1.
  assert.deepEqual([v2.version, v2.previousVersionId], [2, v1.id]);
  assert.notEqual(v2.fingerprint, v1.fingerprint);
  // forceNewVersion stores identical content again, as version 3.
  assert.deepEqual([v3.version, v3.fingerprint, v3.previousVersionId], [3, v2.fingerprint, v2.id]);
  // suiteId is normalized and counts its own versions from 1.
  assert.deepEqual([eu.suiteId, eu.version, eu.previousVersionId], ["reply-flow-eu", 1, undefined]);
  // previousVersionId is stored as given, here a version of another suite id.
  assert.deepEqual([branch.suiteId, branch.version, branch.previousVersionId], ["reply-flow-eu", 2, v1.id]);
  assert.equal(latest?.id, v3.id);
});

test("the filter keeps every set field: id (normalized), tags, and the last n", async () => {
  const { v1, v2, v3, eu, branch, smoke, lastTwo, everyTag, shorthand } = await main();
  assert.deepEqual(smoke.map((record) => record.id), [v1.id]);
  assert.deepEqual(lastTwo.map((record) => record.id), [v2.id, v3.id]);
  assert.deepEqual(everyTag.map((record) => record.id), [v1.id]);
  assert.deepEqual(shorthand.map((record) => record.id), [eu.id, branch.id]);
});

test("an invalid suite is refused before anything is saved", async () => {
  const registry = new InMemoryEvalRegistry();
  const empty = { id: "empty", cases: [] } as unknown as WorkflowEvalSuite;
  await assert.rejects(registry.saveWorkflowSuite({ suite: empty }), /WorkflowEvalSuite requires at least one case\./);
  assert.deepEqual(await registry.listWorkflowSuites(), []);
});
