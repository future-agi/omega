import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./checks.ts";

test("a check keeps its evidence, trimmed and de-duplicated, and refuses an empty assertion list", async (t) => {
  t.mock.method(console, "log", () => {});
  const { stored, refusals } = await main();
  assert.deepEqual(stored?.assertions, ["the login suite exits 0"]);
  assert.deepEqual(stored?.evidenceRefs, ["artifact:junit.xml"]);
  assert.equal(stored?.oracleKind, "execution");
  assert.equal(stored?.trustTier, "strong");
  assert.deepEqual(stored?.command, { command: ["pnpm", "test", "--filter", "login"], exitCode: 0, durationMs: 8400 });
  assert.equal(stored?.summary, "42 tests passed.");
  assert.deepEqual(stored?.metadata, { shard: 3 });
  assert.deepEqual(refusals, {
    "no assertion": "GroundTruthCheck requires checks[0].assertions.",
    "blank id": "checks[0].id is required.",
    "empty command": "GroundTruthCommandEvidence requires command."
  });
});
