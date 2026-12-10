// Schema versions in code, keyless: the real migration planner, readiness rule and stamp.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./schema.ts";

test("a saved spec loads only with gate evidence, and a newer spec never loads", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "saved spec: review_required, gates schema_parser, framework_conformance, regression_replay, release_binding",
    "readiness: review_required -> ready",
    "  Schema migration gates are satisfied by release-bot.",
    "stamped 2026-05-25: current",
    "written for 2027-01-01: blocked, even with evidence: blocked"
  ]);
  assert.deepEqual(result.withoutEvidence.missingGateIds.length, 4);
  assert.deepEqual(result.stamped.metadata, { omegaSchemaVersion: "2026-05-25", omegaSchemaArtifactKind: "agent_spec" });
});

test("an unknown artifact kind is the one thing the planner throws on", async () => {
  const { planOmegaSchemaMigration } = await import("@omega/core");
  assert.throws(() => planOmegaSchemaMigration({ artifactKind: "no_such_kind" as never }));
});
