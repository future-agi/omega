// Runs the commands help/upgrading tells a reader to run on their stored specs: plan a migration,
// stamp the schema version, plan again. The built CLI runs in a scratch directory with its own HOME.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../../..");
const CLI = join(REPO, "packages/cli/dist/index.js");

function omega(cwd: string, ...args: string[]) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }
  });
  return { code: run.status, out: run.stdout };
}

test("an unversioned spec needs review; stamped, it is current and still valid", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-stamp-"));
  try {
    copyFileSync(join(REPO, "omega.agent.json"), join(dir, "omega.agent.json"));
    const plan = ["schema", "migration-plan", "--kind", "agent_spec", "--artifact", "omega.agent.json"];

    const before = omega(dir, ...plan, "--check");
    assert.equal(before.code, 1);
    assert.match(before.out, /^AgentSpec: review_required \(unversioned -> 2026-05-25\)$/m);

    const stamp = ["schema", "stamp", "--kind", "agent_spec", "--artifact", "omega.agent.json"];
    const stamped = omega(dir, ...stamp, "--out", "omega.agent.json");
    assert.equal(stamped.code, 0);
    const spec = JSON.parse(readFileSync(join(dir, "omega.agent.json"), "utf8"));
    assert.equal(spec.metadata.omegaSchemaVersion, "2026-05-25");
    assert.equal(spec.metadata.omegaSchemaArtifactKind, "agent_spec");

    const after = omega(dir, ...plan, "--check");
    assert.equal(after.code, 0);
    assert.match(after.out, /^AgentSpec: current \(2026-05-25 -> 2026-05-25\)$/m);
    assert.equal(omega(dir, "validate", "--spec", "omega.agent.json").code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an older version is a planned migration with gates to pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-plan-"));
  try {
    const args = ["schema", "migration-plan", "--kind", "agent_spec", "--source-version", "2026-01-01"];
    const plan = omega(dir, ...args);
    assert.equal(plan.code, 0);
    assert.match(plan.out, /^AgentSpec: migration_required \(2026-01-01 -> 2026-05-25\)$/m);
    assert.equal(omega(dir, ...args, "--check").code, 1, "--check fails until the gates are approved");
    const gates = "schema_parser,framework_conformance,regression_replay,release_binding";
    assert.equal(omega(dir, ...args, "--approved-gates", gates, "--check").code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
