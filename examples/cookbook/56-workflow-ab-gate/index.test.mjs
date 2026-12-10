// Keyless test for cookbook 56. Run: node --test examples/cookbook/56-workflow-ab-gate/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { tempDir } from "../_shared/fixtures.mjs";
import { compareRuns, copyProject, EVAL_STORE, omega, pickWinner, recordRun } from "./index.mjs";

// Keyless by construction, and no ambient trace settings.
delete process.env.OMEGA_LIVE_VERTEX;
delete process.env.OMEGA_TRACE_FILE;
delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

const CRITICAL = ["status.passed", "failure.failedCases", "judge.failedRequired"];
const readJson = (dir, file) => JSON.parse(readFileSync(join(dir, file), "utf8"));

let dir;
let production;
let reworded;
let draftOnly;
before(() => {
  dir = copyProject();
  production = recordRun(dir, "workflows/production.workflow.json");
  reworded = recordRun(dir, "workflows/reworded.workflow.json");
  draftOnly = recordRun(dir, "workflows/draft-only.workflow.json");
});

test("each workflow eval is recorded; the draft-only candidate fails the reviewer judges", () => {
  assert.deepEqual([production.exit, production.passed, production.score], [0, true, 1]);
  assert.deepEqual([reworded.exit, reworded.passed, reworded.score], [0, true, 1]);
  assert.deepEqual([draftOnly.exit, draftOnly.passed], [1, false]);
  assert.equal(draftOnly.score.toFixed(3), "0.786");
  assert.deepEqual(draftOnly.cases, [
    { id: "refund-question", passed: false, failed: ["draft-then-review", "reviewer-present"] },
    { id: "refund-timing", passed: false, failed: ["draft-then-review", "reviewer-present"] }
  ]);
  // All three runs are in the eval store under their ids.
  const store = readFileSync(join(dir, EVAL_STORE), "utf8");
  for (const run of [production, reworded, draftOnly]) assert.ok(store.includes(run.runId), run.runId);
});

test("the gate ships a candidate with no critical regression and blocks one that loses the reviewer", () => {
  const ship = compareRuns(dir, production.runId, reworded.runId);
  assert.equal(ship.exit, 0);
  assert.deepEqual(ship.critical, []);
  assert.ok(ship.changes.some((change) => change.id === "identity.workflowFingerprint" && change.direction === "changed"));

  const block = compareRuns(dir, production.runId, draftOnly.runId);
  assert.equal(block.exit, 1);
  assert.equal(block.status, "regressed");
  assert.deepEqual(block.critical, CRITICAL);
  assert.equal(block.changes.find((change) => change.id === "judge.failedRequired").to, 4);
});

test("--fail-on-regression blocks a clear improvement over one extra superstep; --fail-on-critical lets it through", () => {
  // draft-only as the baseline, production as the candidate: every quality metric improves.
  const strict = compareRuns(dir, draftOnly.runId, production.runId, { failOn: "any" });
  assert.equal(strict.exit, 1);
  assert.equal(strict.status, "regressed");
  const improved = strict.changes.filter((change) => change.direction === "improved").map((change) => change.id);
  for (const id of CRITICAL) assert.ok(improved.includes(id), id);
  const superstep = strict.changes.find((change) => change.id === "trajectory.maxSupersteps");
  assert.deepEqual([superstep.direction, superstep.severity, superstep.from, superstep.to], ["regressed", "warning", 3, 4]);

  const critical = compareRuns(dir, draftOnly.runId, production.runId);
  assert.deepEqual([critical.exit, critical.critical], [0, []]);
});

test("workflow optimize keeps production on a tie, rejects draft-only, and switches when production is not first", () => {
  const winner = pickWinner(dir);
  assert.equal(winner.exit, 0);
  assert.deepEqual([winner.accepted, winner.selected, winner.baseline], [false, "production", "production"]);
  assert.deepEqual(winner.candidates.map((item) => [item.id, item.passed, item.score.toFixed(3)]), [
    ["production", true, "1.000"], ["reworded", true, "1.000"], ["draft-only", false, "0.786"]
  ]);
  assert.deepEqual(winner.candidates[2].violations, [
    "score 0.786 below minScore 1.000", "failed workflow eval suites 1 above maxFailedSuites 0", "all workflow eval suites must pass"
  ]);
  assert.deepEqual(winner.selectedWorkflow, readJson(dir, "workflows/production.workflow.json"));

  // With draft-only as what ships today, the plan accepts the reviewed workflow.
  const plan = readJson(dir, "ab.optimize.json");
  writeFileSync(join(dir, "switch.optimize.json"), JSON.stringify({ ...plan, candidates: [plan.candidates[2], plan.candidates[0]] }));
  const switched = pickWinner(dir, { plan: "switch.optimize.json" });
  assert.deepEqual([switched.exit, switched.accepted, switched.selected, switched.baseline], [0, true, "production", "draft-only"]);
});

test("OMEGA_TRACE_FILE does not change the verdicts (F-014)", () => {
  const traceFile = join(tempDir("omega-cookbook-56-trace-"), "trace.json");
  const withFile = recordRun(dir, "workflows/production.workflow.json", { env: { OMEGA_TRACE_FILE: traceFile } });
  assert.deepEqual([withFile.exit, withFile.passed, withFile.score], [0, true, 1]);
  assert.deepEqual(withFile.cases, production.cases);
  assert.ok(statSync(traceFile).size > 0);
  assert.equal(compareRuns(dir, production.runId, withFile.runId).exit, 0);
});

test("a workflow sequence judge with an unknown or mis-cased mode is refused before anything runs (W-037)", () => {
  writeFileSync(join(dir, "typo.eval.json"), JSON.stringify({
    id: "typo",
    judges: [{ id: "reviewer-first", kind: "workflow.agent.sequence", params: { ids: ["reply-reviewer", "reply-drafter"], mode: "Exact" } }],
    cases: [{ id: "c", input: "hello" }]
  }));
  const typo = omega(["workflow", "eval", "workflows/production.workflow.json", "--suite", "typo.eval.json", "--json"], { cwd: dir });
  assert.equal(typo.exit, 1);
  assert.equal(typo.stdout, "");
  assert.equal(typo.stderr, '$.judges[0].params.mode must be one of exact, prefix, subsequence; got "Exact".\n');

  // A judge inside a case is checked too, and the message gives its path.
  writeFileSync(join(dir, "typo2.eval.json"), JSON.stringify({
    id: "typo2",
    judges: [],
    cases: [{ id: "c", input: "hello", judges: [{ id: "node-order", kind: "workflow.node.sequence", params: { ids: ["draft"], mode: "unordered" } }] }]
  }));
  const nested = omega(["workflow", "eval", "workflows/production.workflow.json", "--suite", "typo2.eval.json", "--json"], { cwd: dir });
  assert.equal(nested.exit, 1);
  assert.equal(nested.stderr, '$.cases[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "unordered".\n');

  // Lowercase modes, or no mode (subsequence), are accepted.
  writeFileSync(join(dir, "exact.eval.json"), JSON.stringify({
    id: "exact",
    judges: [{ id: "reviewer-only", kind: "workflow.agent.sequence", params: { ids: ["reply-reviewer"], mode: "exact" } }],
    cases: [{ id: "c", input: "hello" }]
  }));
  const exact = omega(["workflow", "eval", "workflows/production.workflow.json", "--suite", "exact.eval.json", "--json"], { cwd: dir });
  assert.equal(exact.exit, 1); // an exact match fails: the drafter ran first
  assert.equal(exact.json.cases[0].judges[0].reason, "Workflow agent sequence did not match in exact mode.");
});

test("node examples/cookbook/56-workflow-ab-gate/index.mjs prints the gate and the winner", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^production exit 0 {2}passed 2\/2 cases, score 1\.000$/m);
  assert.match(run.stdout, /^ {2}gate \(--fail-on-critical\): exit 0, \w+, critical: none -> ship$/m);
  assert.match(run.stdout, /^ {2}gate \(--fail-on-critical\): exit 1, regressed, critical: status\.passed, failure\.failedCases, judge\.failedRequired -> block$/m);
  assert.match(run.stdout, /^workflow optimize: exit 0, accepted false, selected production \(baseline production\)$/m);
});
