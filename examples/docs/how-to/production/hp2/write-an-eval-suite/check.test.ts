// Tests "Write an eval suite": the output block (a failing case, why it failed, the fix), what the
// suite's judges check, what the model was sent, the CI exit codes, and the scaffold's smoke suite.
// Every command is the built CLI; the model is a stand-in OpenAI-compatible endpoint on 127.0.0.1.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { scratchProject } from "../support/omega-cli.ts";
import { CI_SCRIPT, EVAL_ARGS, JSON_COMMAND, failedJudges, main, withReturnsModel, type EvalJson } from "./check.ts";

test("check that it works: one case fails and says why; the fix makes the script exit 0", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, runs } = await main();
  assert.deepEqual(runs.map((run) => run.exit), [1, 0]);
  assert.deepEqual(lines, [
    "$ bash ci-eval.sh",
    "Eval suite: returns-desk",
    "Provider: chat-completions (model gpt-6-luna, provider id openai:gpt-6-luna)",
    "Spec: omega.agent.json",
    "Suite: omega.eval.json",
    "Result: failed (2/3 cases, score 0.889)",
    "",
    "- return-window: passed score=1.000 trace=<trace id>",
    "- damaged-item: failed score=0.667 trace=<trace id>; failed: asks-for-photo",
    "  output: Sorry it arrived cracked. You can return it within 30 days of delivery.",
    '  reason: asks-for-photo: Output contained 0/2 expected text fragment(s). Expected any of: "photo", "picture".',
    "- refund-method: passed score=1.000 trace=<trace id>",
    "(exit 1)",
    "$ omega eval ... --json > result.json",
    "answer: damaged-item: Sorry it arrived cracked. You can return it within 30 days of delivery.",
    'why: damaged-item / asks-for-photo: Output contained 0/2 expected text fragment(s). Expected any of: "photo", "picture".',
    "$ bash ci-eval.sh   # after adding the photo rule to the instructions",
    "Eval suite: returns-desk",
    "Provider: chat-completions (model gpt-6-luna, provider id openai:gpt-6-luna)",
    "Spec: omega.agent.json",
    "Suite: omega.eval.json",
    "Result: passed (3/3 cases, score 1.000)",
    "",
    "- return-window: passed score=1.000 trace=<trace id>",
    "- damaged-item: passed score=1.000 trace=<trace id>",
    "- refund-method: passed score=1.000 trace=<trace id>",
    "(exit 0)"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("step 3: the CI script runs the exact command the page shows", () => {
  const script = readFileSync(CI_SCRIPT, "utf8");
  assert.match(script, /^set -euo pipefail$/m);
  assert.ok(
    script.includes(
      "omega eval --spec omega.agent.json --suite omega.eval.json \\\n  --provider chat-completions --provider-id openai:gpt-6-luna\n"
    )
  );
});

test("step 2: suite judges run on every case, before the case's own; a case score is their mean", async () => {
  await withReturnsModel(async (project, env) => {
    const run = await project.bash(JSON_COMMAND, env);
    assert.equal(run.exit, 1, "the command exits 1 while a case fails");
    const result = project.readJson<EvalJson>("result.json");
    assert.deepEqual(result.cases.map((item) => [item.id, item.judges.map((judge) => judge.id)]), [
      ["return-window", ["no-run-failure", "one-model-call", "states-window"]],
      ["damaged-item", ["no-run-failure", "one-model-call", "asks-for-photo"]],
      ["refund-method", ["no-run-failure", "one-model-call", "original-payment", "gives-timing"]]
    ]);
    const damaged = result.cases.find((item) => item.id === "damaged-item")!;
    assert.equal(Number(damaged.score.toFixed(3)), 0.667, "two of three judges passed");
    assert.equal(damaged.passed, false, "a failed judge is required by default, so the case fails");
    assert.equal(Number(result.score.toFixed(3)), 0.889, "the suite score is the mean of the case scores");
    assert.deepEqual(failedJudges(result), [
      "answer: damaged-item: Sorry it arrived cracked. You can return it within 30 days of delivery.",
      'why: damaged-item / asks-for-photo: Output contained 0/2 expected text fragment(s). Expected any of: "photo", "picture".'
    ]);
  });
});

test("step 3: each case is one run on your model, with the spec's instructions and the case input", async () => {
  await withReturnsModel(async (project, env, requests) => {
    const run = await project.omega(EVAL_ARGS, env);
    assert.equal(run.exit, 1);
    assert.equal(requests.length, 3, "one model call per case");
    assert.deepEqual(requests.map((request) => request.user), [
      "Can I still return shoes I bought three weeks ago?",
      "My blender arrived cracked. What should I do?",
      "Where does my refund go, and when?"
    ]);
    for (const request of requests) {
      assert.equal(request.model, "gpt-6-luna", "OMEGA_MODEL is the name sent to the endpoint");
      assert.equal(request.authorization, "Bearer from-a-secret", "the key comes from OMEGA_MODEL_API_KEY");
      assert.match(request.system, /Returns are accepted within 30 days of delivery\./);
    }
  });
});

test("if something goes wrong: without --provider-id the spec's model has no provider", async () => {
  await withReturnsModel(async (project, env, requests) => {
    const run = await project.omega(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json",
      "--provider", "chat-completions"], env);
    assert.equal(run.exit, 1);
    assert.match(run.stdout + run.stderr, /No provider is registered for model 'openai:gpt-6-luna'/);
    assert.equal(requests.length, 0, "nothing reaches the model");
  });
});

test("if something goes wrong: with no endpoint set, the command stops before any case runs", async () => {
  await withReturnsModel(async (project, _env, requests) => {
    const run = await project.omega(EVAL_ARGS);
    assert.equal(run.exit, 1);
    assert.match(run.stderr, /Missing --base-url or OMEGA_MODEL_BASE_URL for chat-completions provider\./);
    assert.equal(requests.length, 0);
  });
});

test("before you start: omega init writes a spec and a smoke suite that passes on the echo model", async () => {
  const project = scratchProject(null, "omega-eval-init-");
  try {
    const init = await project.omega(["init", "returns-desk"]);
    assert.equal(init.exit, 0, init.stderr);
    const smoke = await project.bash("cd returns-desk && omega eval --spec omega.agent.json --suite omega.eval.json");
    assert.equal(smoke.exit, 0, smoke.stdout + smoke.stderr);
    assert.match(smoke.stdout, /^Provider: echo$/m);
    assert.match(smoke.stdout, /^Result: passed \(6\/6 cases, score 1\.000\)$/m);
    const suite = project.readJson<{ cases: { judges: { kind: string; params: { all: string[] } }[] }[] }>(
      "returns-desk/omega.eval.json"
    );
    const judges = suite.cases.flatMap((item) => item.judges);
    assert.ok(judges.every((judge) => judge.kind === "output.contains" && judge.params.all[0] === "Echo:"),
      "the smoke suite only checks that the echo model answered");
  } finally {
    project.remove();
  }
});
