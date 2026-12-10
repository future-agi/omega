// Tests "A/B test a workflow": the gate's verdict on each candidate (the page's output block), what
// each step records, the two failure flags, the optimize variation, and the limits the page states.
// Every command is the built CLI on its echo model.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startChatModel } from "../support/local-servers.ts";
import { scratchProject } from "../support/omega-cli.ts";
import { CANDIDATES, PROJECT, SCRIPT, main } from "./check.ts";

interface Change {
  readonly id: string;
  readonly direction: string;
  readonly severity: string;
}
interface Comparison {
  readonly status: string;
  readonly criticalRegressions: number;
  readonly changes: readonly Change[];
}

test("check that it works: the shorter drafts ship, the draft-only workflow is blocked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, runs } = await main();
  assert.deepEqual(lines, [
    `$ bash ab-test.sh ${CANDIDATES[0]}`,
    "Critical regressions: 0",
    "(exit 0)",
    "candidate failed: nothing",
    `$ bash ab-test.sh ${CANDIDATES[1]}`,
    "Critical regressions: 3",
    "- status.passed: regressed (critical) Workflow eval pass status changed from true to false.",
    "- failure.failedCases: regressed (critical) Failed workflow eval cases regressed from 0 to 2 (+2).",
    "- judge.failedRequired: regressed (critical) Failed required workflow judges regressed from 0 to 4 (+4).",
    "(exit 1)",
    "candidate failed: draft-then-review, reviewer-present"
  ]);
  assert.deepEqual(runs.map((run) => run.exit), [0, 1]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("step 2: both runs are recorded against one suite, the failing one included", async () => {
  const project = scratchProject(PROJECT, "omega-ab-test-");
  try {
    const run = await project.bash(SCRIPT, ["workflows/draft-only.workflow.json"]);
    assert.equal(run.exit, 1);
    const read = (name: string) =>
      JSON.parse(readFileSync(join(project.dir, `.omega/ab/${name}.json`), "utf8")) as {
        passed: boolean;
        score: number;
        runRecord: { id: string; suiteFingerprint: string; workflowFingerprint: string; passed: boolean };
      };
    const baseline = read("baseline");
    const candidate = read("candidate");
    assert.deepEqual([baseline.passed, baseline.score], [true, 1]);
    assert.deepEqual([candidate.passed, candidate.score], [false, 0.7]);
    assert.equal(candidate.runRecord.passed, false, "a failing run is recorded too");
    assert.equal(baseline.runRecord.suiteFingerprint, candidate.runRecord.suiteFingerprint);
    assert.notEqual(baseline.runRecord.workflowFingerprint, candidate.runRecord.workflowFingerprint);
    const store = JSON.parse(readFileSync(join(project.dir, ".omega/evals.json"), "utf8")) as { workflowRuns: { id: string }[] };
    assert.deepEqual(store.workflowRuns.map((r) => r.id).sort(), [baseline.runRecord.id, candidate.runRecord.id].sort());
  } finally {
    project.remove();
  }
});

test("step 3: --fail-on-regression also fails on a warning; --fail-on-critical does not", async () => {
  const project = scratchProject(PROJECT, "omega-ab-test-");
  try {
    const record = async (workflow: string) => {
      const run = await project.omega(["workflow", "eval", workflow, "--suite", "reply.eval.json", "--record-run", "--json"]);
      return (JSON.parse(run.stdout) as { runRecord: { id: string } }).runRecord.id;
    };
    // Adding the reviewer back to draft-only improves every quality metric and adds a superstep.
    const draftOnly = await record("workflows/draft-only.workflow.json");
    const production = await record("workflows/production.workflow.json");
    const compare = (flag: string) => project.omega(["workflow", "eval-compare", draftOnly, production, flag, "--json"]);
    const critical = await compare("--fail-on-critical");
    assert.equal(critical.exit, 0);
    const { comparison } = JSON.parse(critical.stdout) as { comparison: Comparison };
    assert.equal(comparison.criticalRegressions, 0);
    assert.equal(comparison.status, "regressed", "one warning makes the status regressed");
    assert.deepEqual(comparison.changes.find((c) => c.id === "trajectory.maxSupersteps"), {
      ...comparison.changes.find((c) => c.id === "trajectory.maxSupersteps"),
      direction: "regressed",
      severity: "warning"
    });
    assert.equal((await compare("--fail-on-regression")).exit, 1);
  } finally {
    project.remove();
  }
});

test("variation: workflow optimize scores every candidate and keeps production on a tie", async () => {
  const project = scratchProject(PROJECT, "omega-ab-test-");
  try {
    // The command the variation shows, then the same with --json to read the scores.
    const shown = await project.omega(["workflow", "optimize", "--plan", "ab.optimize.json",
      "--selected-workflow-out", ".omega/selected.workflow.json"]);
    assert.equal(shown.exit, 0, shown.stderr);
    assert.match(shown.stdout, /^Accepted: no$/m);
    assert.match(shown.stdout, /^Selected: production workflow=support-reply score=1\.000$/m);
    assert.match(shown.stdout, /^- draft-only: failed score=0\.700 /m);
    const run = await project.omega(["workflow", "optimize", "--plan", "ab.optimize.json", "--json"]);
    assert.equal(run.exit, 0, run.stderr);
    const { result } = JSON.parse(run.stdout) as {
      result: {
        accepted: boolean;
        selected: { candidate: { id: string } };
        candidates: { candidate: { id: string }; score: number; passed: boolean }[];
      };
    };
    assert.equal(result.accepted, false);
    assert.equal(result.selected.candidate.id, "production");
    assert.deepEqual(result.candidates.map((c) => [c.candidate.id, c.score, c.passed]),
      [["production", 1, true], ["shorter", 1, true], ["draft-only", 0.7, false]]);
    const selected = JSON.parse(readFileSync(join(project.dir, ".omega/selected.workflow.json"), "utf8")) as { name: string };
    assert.equal(selected.name, "Support reply: draft, then review");
  } finally {
    project.remove();
  }
});

test("limits: a run of another suite is only 'changed'; a SQLite store works the same way", async () => {
  const project = scratchProject(PROJECT, "omega-ab-test-");
  try {
    const suite = JSON.parse(readFileSync(join(project.dir, "reply.eval.json"), "utf8")) as { judges: { id: string }[] };
    project.write("easier.eval.json", JSON.stringify({ ...suite, judges: suite.judges.filter((j) => j.id === "succeeded") }));
    const record = async (workflow: string, suiteFile: string) => {
      const run = await project.omega(["workflow", "eval", workflow, "--suite", suiteFile, "--record-run",
        "--eval-store", ".omega/evals.sqlite", "--json"]);
      return (JSON.parse(run.stdout) as { runRecord: { id: string } }).runRecord.id;
    };
    const baseline = await record("workflows/production.workflow.json", "reply.eval.json");
    const candidate = await record("workflows/draft-only.workflow.json", "easier.eval.json");
    const run = await project.omega(["workflow", "eval-compare", baseline, candidate, "--eval-store", ".omega/evals.sqlite",
      "--fail-on-critical", "--json"]);
    assert.equal(run.exit, 0, "the easier suite hides the missing reviewer");
    const { comparison } = JSON.parse(run.stdout) as { comparison: Comparison };
    assert.equal(comparison.criticalRegressions, 0);
    assert.equal(comparison.changes.find((c) => c.id === "identity.suiteFingerprint")?.direction, "changed");
  } finally {
    project.remove();
  }
});

test("variation: the same commands run on your own model when each agent names the provider id", async () => {
  const model = await startChatModel(({ user }) => `Thanks for writing. About your refund: ${user}`);
  const project = scratchProject(PROJECT, "omega-ab-test-");
  try {
    const workflow = readFileSync(join(project.dir, "workflows/production.workflow.json"), "utf8");
    project.write("workflows/production.workflow.json", workflow.replaceAll('"model": "echo"', '"model": "openai:gpt-4o-mini"'));
    const env = { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "from-the-ci-secret-store" };
    // The command the variation shows.
    const run = await project.omega(["workflow", "eval", "workflows/production.workflow.json", "--suite", "reply.eval.json",
      "--record-run", "--provider", "chat-completions", "--provider-id", "openai:gpt-4o-mini", "--json"], env);
    assert.equal(run.exit, 0, run.stdout + run.stderr);
    assert.equal(model.requests.length, 4, "two agents, two cases");
    assert.ok(model.requests.every((request) => request.model === "gpt-4o-mini"));
    // Without --provider-id, the agents name a provider the CLI did not register.
    const unregistered = await project.omega(["workflow", "eval", "workflows/production.workflow.json", "--suite",
      "reply.eval.json", "--provider", "chat-completions", "--json"], env);
    assert.equal(unregistered.exit, 1);
    assert.equal(model.requests.length, 4, "no request reached the model");
  } finally {
    project.remove();
    await model.close();
  }
});
