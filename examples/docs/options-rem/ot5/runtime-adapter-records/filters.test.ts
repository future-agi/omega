// Record filters: each field narrows the list, fields combine with AND, `tag` and `tags` are merged
// and all must be present, `adapterId` is compared exactly, and `limit` keeps the newest records
// (0 or a negative number returns none, a fraction is rounded down).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./filters.ts";
import { seededRegistry } from "./seed.ts";

test("record filters", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]).trim().replace(/ {2,}/g, " | "));
  assert.deepEqual(lines, [
    "manifests, adapterId | incident-summarizer@1, incident-summarizer@2.0.0",
    "and limit 1 | incident-summarizer@2.0.0",
    "kind workflow_runtime | release-flow@1",
    "webhook, agent_run | incident-summarizer@1, incident-summarizer@2.0.0",
    "source admit | release-flow@1",
    "tag sre | incident-summarizer@1",
    "adapterId Incident Summarizer | none",
    "limit 0 | none",
    "readiness, ready false | release-flow blocked 09-21, incident-summarizer review_required 09-22",
    "review_required from cli | incident-summarizer review_required 09-22",
    "lifecycle, status retired | incident-summarizer retired",
    "tags q3-review, release-flow | release-flow accepted",
    "invocations, parent run-1 | run-1.a, run-1.b",
    "root run-1 | run-1.a, run-1.b",
    "childInvocationRef run-1.a | run-1",
    "tool_call, failed | run-1.a",
    "invocationId run-1.b | run-1.b"
  ]);
});

test("tag and tags merge, limit rounds down, and a negative limit returns none", async () => {
  const registry = await seededRegistry();
  const both = await registry.listLifecycle({ tag: "q3-review", tags: ["incident-summarizer"] });
  assert.deepEqual(both.map((record) => record.status), ["promoted"]);
  assert.equal((await registry.listManifests({ limit: 1.9 })).length, 1);
  assert.deepEqual(await registry.listManifests({ limit: -1 }), []);
  const all = await registry.listManifests();
  assert.deepEqual(all.map((record) => record.createdAt.slice(0, 10)), ["2026-09-20", "2026-09-21", "2026-09-22"],
    "oldest first, by createdAt");
  const lifecycle = await registry.listLifecycle({ adapterId: "incident-summarizer" });
  assert.deepEqual(lifecycle.map((record) => record.status), ["promoted", "retired"], "by reviewedAt");
  const readiness = await registry.listReadiness({ adapterId: "incident-summarizer", limit: 1 });
  assert.equal(readiness[0]!.checkedAt.slice(0, 10), "2026-09-22", "readiness is ordered by checkedAt");
  assert.deepEqual(await registry.listInvocations({ rootInvocationId: "run-1", status: "succeeded" })
    .then((records) => records.map((record) => record.invocation.id)), ["run-1.b"], "fields combine with AND");
  assert.deepEqual(await registry.listInvocations({ source: "nightly" }), []);

  const [first] = await registry.listInvocations({ invocationId: "run-1.a" });
  await registry.saveInvocation({
    invocation: { ...first!.invocation, status: "succeeded", completedAt: "2026-09-22T12:30:00.000Z" },
    source: "cli"
  });
  const records = await registry.listInvocations({ invocationId: "run-1.a" });
  assert.deepEqual(records.map((record) => record.status), ["failed", "succeeded"],
    "a status change is a second record of the same call, and invocationId matches both");
  assert.notEqual(records[0]!.id, records[1]!.id);
});
