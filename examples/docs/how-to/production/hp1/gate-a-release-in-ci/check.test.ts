// Tests "Gate a release in CI": the gate's two outcomes (the page's output block), the evidence and
// records each step leaves, and where the gate stops on a failed deployment or a record that is not
// ready. The variations and the limit are in check-variations.test.ts. Every command is the built
// CLI; the deployment and the model are stand-ins on 127.0.0.1.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startHealthEndpoint } from "../support/local-servers.ts";
import { scratchProject } from "../support/omega-cli.ts";
import { NEW_CASE, PROJECT, SCRIPT, main } from "./check.ts";

type Gate = { id: string; required: boolean; status: string };
type Release = { id: string; status: string; environment: string; gates: Gate[]; metadata?: Record<string, unknown> };
const readJson = <T>(dir: string, path: string): T => JSON.parse(readFileSync(join(dir, path), "utf8")) as T;

test("check that it works: the committed project is promoted; a failing case stops the gate at the eval", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, runs } = await main();
  assert.deepEqual(lines, [
    "$ bash release-gate.sh   # the project as committed",
    "eval passed",
    "release <release id> is ready",
    "promoted <release id> to production",
    "(exit 0)",
    "releases recorded: ready development, promoted production",
    "$ bash release-gate.sh   # a new case the agent fails",
    `eval failed: ${NEW_CASE.id}`,
    "(exit 1)",
    "releases recorded: none"
  ]);
  assert.deepEqual(runs.map((run) => run.exit), [0, 1]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("steps 2 to 5: the evidence files, the six required gates, and the promoted record", async () => {
  const health = await startHealthEndpoint();
  const project = scratchProject(PROJECT, "omega-release-gate-");
  try {
    const run = await project.bash(SCRIPT, [], { HEALTH_URL: health.healthUrl });
    assert.equal(run.exit, 0, run.stderr);
    const evalResult = readJson<{ passed: boolean; score: number; cases: { id: string; passed: boolean; output: string }[] }>(
      project.dir, ".omega/gate/eval.json");
    assert.equal(evalResult.passed, true);
    assert.deepEqual(evalResult.cases.map((c) => [c.id, c.passed]), [["keeps-the-error", true], ["keeps-the-area", true]]);
    assert.equal(evalResult.cases[0]?.output, "Echo: Ticket 4411: CSV export in Reports fails with error 500.");
    assert.equal(readJson<{ result: { passed: boolean } }>(project.dir, ".omega/gate/framework-check.json").result.passed, true);
    assert.equal(readJson<{ target: { status: string } }>(project.dir, ".omega/gate/deployment.json").target.status, "ready");
    const created = readJson<{ release: Release }>(project.dir, ".omega/gate/release.json").release;
    assert.equal(created.status, "ready");
    assert.deepEqual(
      created.gates.filter((gate) => gate.required).map((gate) => [gate.id, gate.status]),
      [["contract", "passed"], ["contract_policy", "passed"], ["prompt_version", "passed"],
        ["framework_check", "passed"], ["deployment", "passed"], ["eval", "passed"]]
    );
    const store = readJson<{ releases: Release[] }>(project.dir, ".omega/releases.json").releases;
    assert.deepEqual(store.map((record) => [record.status, record.environment]), [["ready", "development"], ["promoted", "production"]]);
    assert.equal(store[1]?.metadata?.promotedFromReleaseId, created.id);
    assert.equal(store[1]?.metadata?.promotedBy, "ci");
    // After promotion: the history reads the store, oldest first.
    const list = await project.omega(["release", "list"]);
    assert.match(list.stdout, /ready development ticket-triage\n.*promoted production ticket-triage/);
  } finally {
    project.remove();
    await health.close();
  }
});

test("the gate stops on a failed deployment check, before any release is recorded", async () => {
  const health = await startHealthEndpoint({ status: 503, body: { status: "down" } });
  const project = scratchProject(PROJECT, "omega-release-gate-");
  try {
    const run = await project.bash(SCRIPT, [], { HEALTH_URL: health.healthUrl });
    assert.equal(run.exit, 1);
    assert.equal(run.stdout, "eval passed\n");
    assert.equal(existsSync(join(project.dir, ".omega/gate/release.json")), false);
    assert.equal(existsSync(join(project.dir, ".omega/releases.json")), false);
  } finally {
    project.remove();
    await health.close();
  }
});

test("step 4: a record that is not ready stops the gate, and nothing is promoted", async () => {
  const health = await startHealthEndpoint();
  const project = scratchProject(PROJECT, "omega-release-gate-");
  try {
    // With no tools the contract is only degraded: omega contract passes, the record is review_required.
    const spec = readJson<Record<string, unknown>>(project.dir, "omega.agent.json");
    project.write("omega.agent.json", JSON.stringify({ ...spec, tools: [] }));
    const run = await project.bash(SCRIPT, [], { HEALTH_URL: health.healthUrl });
    assert.equal(run.exit, 1);
    assert.match(run.stdout, /^eval passed\nrelease rel_[0-9a-f]{16} is review_required\n$/);
    const store = readJson<{ releases: Release[] }>(project.dir, ".omega/releases.json").releases;
    assert.deepEqual(store.map((record) => record.status), ["review_required"]);
    // release create itself exited 0: the status check is what stopped the job.
    const again = await project.omega(["release", "create", "--spec", "omega.agent.json", "--policy", "release",
      "--contract-policy", "release", "--eval-result", ".omega/gate/eval.json"]);
    assert.equal(again.exit, 0);
    assert.match(again.stdout, /^Omega release: review_required/);
    // And promote refuses such a record with exit 1.
    const refused = await project.omega(["release", "promote", store[0]!.id, "--environment", "production"]);
    assert.equal(refused.exit, 1);
    assert.match(refused.stdout, /^Promotion refused/);
  } finally {
    project.remove();
    await health.close();
  }
});
