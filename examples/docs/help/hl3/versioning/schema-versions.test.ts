// schema-versions.ts reads the stability of each artifact kind from the build, so the versioning
// page's statements about stable, evolving and experimental kinds are checked against the code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { listOmegaSchemaArtifacts } from "@omega/core";
import { main } from "./schema-versions.ts";

test("prints the schema version and each named kind's stability", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "schema version: 2026-05-25",
    "agent_spec: stable",
    "workflow: evolving",
    "portable_trace_replay: experimental"
  ]);
  assert.deepEqual(result.experimental, ["portable_trace_replay"]);
});

test("an unknown kind is reported, not guessed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main(["agent_spec", "no_such_kind"]);
  assert.equal(log.mock.calls[2]?.arguments[0], "no_such_kind: unknown kind");
  assert.deepEqual(result.experimental, []);
});

test("every kind is at the one schema version, and three kinds are stable", () => {
  const artifacts = listOmegaSchemaArtifacts();
  assert.ok(artifacts.every((artifact) => artifact.currentVersion === "2026-05-25"));
  assert.deepEqual(
    artifacts.filter((artifact) => artifact.stability === "stable").map((a) => a.kind),
    ["agent_spec", "eval_suite", "release_record"]
  );
});
