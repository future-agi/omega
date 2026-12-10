// Tests "Run online evals": the output block, what the pinned runs and the release store hold, the
// schedule (a second cycle inside the interval is skipped, and recorded only with --record-skipped),
// the thresholds, unpinned runs (a warning, which does not block the gate), the auto-promote and
// score-the-answers variations, and that `omega release create` accepts the vendor-model spec. The model
// is the real OpenAI provider code against recorded responses; `omega` is the built CLI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DurableRunController, FileDurableRunStore, createOmega, echoModel, parseAgentSpec } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { scratchProject } from "../support/omega-cli.ts";
import { PROJECT, inProject, main, production } from "./check.ts";
import { scoreAnswers } from "./score-answers.ts";
import { recordRelease, serve } from "./serve.ts";

type Window = { onlineEval: { status: string; evaluatedObservations: number; passedObservations: number } };

test("check that it works: one failed run of three fails the window and blocks promotion", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, runs } = await main();
  assert.deepEqual(runs.map((run) => run.exit), [1, 0, 0], "a failed window exits 1; the worker reports in its status");
  assert.deepEqual(lines, [
    "release <release id>: ready, staging",
    "runs: succeeded, failed, succeeded",
    "$ omega release online-evals <release id> --min-observations 3",
    "Omega release online eval: failed",
    "Release: <release id>",
    "Policy: release-online-eval-policy",
    "Observations: 2/3 passed",
    "Pass rate: 0.67",
    "Average score: 0.67",
    "Online eval failed: 2/3 observation(s) passed, 1 failed. Unmet: pass rate 0.67 below minimum 0.95; average score 0.67 below minimum 0.80.",
    "(exit 1)",
    "$ bash online-eval-job.sh",
    "Omega release online eval worker: promotion_blocked",
    "Schedule: staging-online-eval",
    "Attempt: 1",
    "Next run: <time>",
    "Windows: 1",
    "Failed windows: 1",
    "Promotion decisions: 1",
    "Promoted: 0",
    "Blocked promotions: 1",
    "(exit 0)",
    "$ omega release online-eval-worker-runs --schedule-id staging-online-eval",
    "<worker run id> staging-online-eval promotion_blocked <time>",
    "(exit 0)"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("steps 1-2: the release is in the CLI's store, and every run names it", async () => {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const { release } = await production(project);
    const runs = await new FileDurableRunStore(`${project.dir}/.omega/runs.json`).list();
    const byTime = [...runs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    assert.deepEqual(byTime.map((run) => [run.status, run.metadata?.releaseId]), [
      ["succeeded", release.id], ["failed", release.id], ["succeeded", release.id]
    ]);
    assert.match(String(byTime[1]!.error ?? ""), /503/);
    assert.equal(typeof recordRelease, "function");
    assert.equal(typeof serve, "function");
    const listed = await project.omega(["release", "list"]);
    assert.match(listed.stdout, new RegExp(`^${release.id} ready staging order-desk`, "m"));
  } finally {
    project.remove();
  }
});

test("step 3: thresholds decide the window; a run with no release id counts only with --include-unpinned", async () => {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const { release } = await production(project);
    const judge = async (...flags: string[]) =>
      (JSON.parse((await project.omega(["release", "online-evals", release.id, ...flags, "--json"])).stdout) as Window).onlineEval;
    assert.equal((await judge("--min-pass-rate", "0.6", "--min-average-score", "0.6")).status, "passed");
    assert.equal((await judge("--min-observations", "4", "--min-pass-rate", "0.6", "--min-average-score", "0.6")).status, "failed");
    // One more run of the agent, served without a release id.
    await inProject(project, async () => {
      const agent = parseAgentSpec({ ...project.readJson<object>("omega.agent.json"), model: "echo" });
      const runs = new DurableRunController({
        runtime: createOmega({ providers: [echoModel()], agents: [agent] }).runtime,
        store: new FileDurableRunStore(".omega/runs.json")
      });
      await runs.start(agent, { input: "Hello?" });
    });
    assert.equal((await judge()).evaluatedObservations, 3, "the unpinned run is not counted");
    const withUnpinned = await judge("--include-unpinned");
    assert.deepEqual([withUnpinned.evaluatedObservations, withUnpinned.passedObservations], [4, 3]);
    // A window that meets every threshold but counts an unpinned run is a warning, which the gate lets through.
    const gated = JSON.parse((await project.omega(["release", "online-eval-worker", "--schedule-id", "unpinned",
      "--environment", "staging", "--include-unpinned", "--gate-promotion",
      "--min-pass-rate", "0.6", "--min-average-score", "0.6", "--json"])).stdout) as {
      workerRun: { status: string; windows: { status: string }[]; promotionDecisions: { status: string }[] };
    };
    assert.deepEqual(gated.workerRun.windows.map((window) => window.status), ["warning"]);
    assert.deepEqual(gated.workerRun.promotionDecisions.map((decision) => decision.status), ["ready"]);
    assert.equal(gated.workerRun.status, "completed");
  } finally {
    project.remove();
  }
});

test("step 4: the job attaches the window to the release; inside the interval the next cycle is skipped", async () => {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const { release } = await production(project);
    assert.equal((await project.bash("bash online-eval-job.sh")).exit, 0);
    const store = project.readJson<{ releases: { id: string; metadata?: { latestOnlineEvalStatus?: string } }[] } | { id: string; metadata?: { latestOnlineEvalStatus?: string } }[]>(".omega/releases.json");
    const records = Array.isArray(store) ? store : store.releases;
    assert.equal(records.find((record) => record.id === release.id)?.metadata?.latestOnlineEvalStatus, "failed");
    const again = await project.bash("bash online-eval-job.sh");
    assert.match(again.stdout, /^Omega release online eval worker: skipped$/m);
    const history = async (...flags: string[]) => (await project.omega(["release", "online-eval-worker-runs",
      "--schedule-id", "staging-online-eval", ...flags])).stdout.trim().split("\n").filter(Boolean);
    assert.equal((await history()).length, 1, "a skipped cycle is not recorded by default");
    const recorded = await project.omega(["release", "online-eval-worker", "--schedule-id", "staging-online-eval",
      "--environment", "staging", "--min-observations", "3", "--gate-promotion", "--record-skipped"]);
    assert.match(recorded.stdout, /^Omega release online eval worker: skipped$/m);
    const skipped = await history("--status", "skipped");
    assert.equal(skipped.length, 1);
    assert.match(skipped[0]!, / staging-online-eval skipped /);
    const forced = await project.omega(["release", "online-eval-worker", "--schedule-id", "staging-online-eval",
      "--environment", "staging", "--min-observations", "3", "--gate-promotion", "--force"]);
    assert.match(forced.stdout, /^Omega release online eval worker: promotion_blocked$/m);
    const elsewhere = await project.omega(["release", "online-eval-worker", "--schedule-id", "production-online-eval",
      "--environment", "production", "--gate-promotion"]);
    assert.match(elsewhere.stdout, /^Windows: 0$/m, "no ready release in production");
    const empty = await project.omega(["release", "online-evals", release.id, "--run-store", ".omega/other-runs.json"]);
    assert.match(empty.stdout, /No fresh release-pinned online eval observations were available\./);
  } finally {
    project.remove();
  }
});

test("worker flags: a recorded skip restarts the interval, so a scheduler faster than it never runs a cycle again", async () => {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const cycle = async (scheduleId: string, now: string, ...flags: string[]) => {
      const run = await project.omega(["release", "online-eval-worker", "--schedule-id", scheduleId,
        "--interval-ms", "300000", "--now", now, ...flags, "--json"]);
      assert.equal(run.exit, 0, run.stderr);
      return (JSON.parse(run.stdout) as { workerRun: { status: string } }).workerRun.status;
    };
    // A scheduler calls every 4 minutes; the interval is 5.
    const calls = ["12:00", "12:04", "12:08", "12:12"].map((time) => `2026-09-25T${time}:00.000Z`);
    // Without --record-skipped, a skip leaves the clock alone: 12:04 is skipped and 12:08 runs.
    const plain = [];
    for (const now of calls) plain.push(await cycle("plain", now));
    assert.deepEqual(plain, ["completed", "skipped", "completed", "skipped"]);
    // With it, each recorded skip moves the next due time 5 minutes past itself: nothing runs after 12:00.
    const recorded = [];
    for (const now of calls) recorded.push(await cycle("recorded", now, "--record-skipped"));
    assert.deepEqual(recorded, ["completed", "skipped", "skipped", "skipped"]);
  } finally {
    project.remove();
  }
});

test("variation: with every run passing, --auto-promote promotes the release to production", async () => {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const { release, statuses } = await production(project, false);
    assert.deepEqual(statuses, ["succeeded", "succeeded", "succeeded"]);
    const run = await project.omega(["release", "online-eval-worker", "--schedule-id", "staging-online-eval",
      "--environment", "staging", "--min-observations", "3", "--auto-promote", "--target-environment", "production"]);
    assert.equal(run.exit, 0, run.stderr);
    assert.match(run.stdout, /^Omega release online eval worker: promoted$/m);
    const listed = await project.omega(["release", "list"]);
    assert.match(listed.stdout, /promoted production order-desk/);
    assert.ok(listed.stdout.includes(release.id));
  } finally {
    project.remove();
  }
});

test("variation: score the answers, by running sampled questions as a suite on the release's spec", async () => {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const release = await inProject(project, recordRelease);
    const answers = ["Order A-100 left our warehouse today.", "Yes, you can change it until it ships.",
      "Order C-300 arrives on Friday."];
    const questions = ["Where is order A-100?", "Can I change the address on order B-200?", "When does order C-300 arrive?"];
    const { result: window, requests } = await withReplay({
      exchanges: questions.map((question, index) =>
        replyExchange(MODELS.openai, { id: `s${index}`, text: answers[index]! }, { userIncludes: [question] }))
    }, () => inProject(project, () => scoreAnswers(release)));
    assert.equal(requests.length, 3);
    assert.ok(requests.every((request) => request.view.system.includes("Answer questions about orders in one sentence.")),
      "every case runs the release's instructions");
    assert.equal(window.status, "failed");
    assert.deepEqual([window.passedObservations, window.evaluatedObservations], [2, 3]);
    assert.deepEqual(window.observations.map((o) => [o.caseId, o.source, o.releaseId, o.passed]), [
      ["where-a-100", "eval_run", release.id, true],
      ["address-b-200", "eval_run", release.id, false],
      ["arrival-c-300", "eval_run", release.id, true]
    ]);
    const judges = window.observations[1]!.metadata?.judgeResults as { id: string; passed: boolean }[];
    assert.deepEqual(judges.map((judge) => [judge.id, judge.passed]), [["no-run-failure", true], ["names-the-order", false]]);
    assert.match(window.summary, /Unmet: pass rate 0\.67 below minimum 0\.90/);
  } finally {
    project.remove();
  }
});

test("omega release create checks the contract against the spec's vendor model, so the example's spec is not blocked", async () => {
  const project = scratchProject(PROJECT, "omega-online-evals-");
  try {
    const created = await project.omega(["release", "create", "--spec", "omega.agent.json", "--environment", "staging"]);
    assert.equal(created.exit, 0, created.stderr);
    assert.doesNotMatch(created.stdout, /^Omega release: blocked$/m);
    assert.doesNotMatch(created.stdout, /REQUIRED FAILED contract/);
  } finally {
    project.remove();
  }
});
