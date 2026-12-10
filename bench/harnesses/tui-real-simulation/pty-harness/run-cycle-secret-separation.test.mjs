import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { publicSelectedBatch } from "./public-selected-batch.mjs";
import { evaluateWebArenaOfficialTask } from "./webarena-official-evaluator.mjs";

const exactAnswer = "EVALUATOR_ONLY_EXACT_ANSWER_751";
const rawAnnotation = "EVALUATOR_ONLY_RAW_ANNOTATION_751";
const tau2StateBearingTaskId = "[support_issue]hidden_initial_state|hidden_required_action[PERSONA:None]";

function privateWebArenaTask() {
  const evaluation = {
    eval_types: ["string_match"],
    reference_answers: { must_include: [exactAnswer] },
    reference_answer_raw_annotation: rawAnnotation,
  };
  return {
    id: "webarena-secret-separation",
    family: "webarena",
    category: "browser",
    timeout: 120000,
    turns: ["Report the requested account name."],
    sourcePrompt: "Report the requested account name.",
    sites: ["gitlab"],
    storage_state: "./.auth/gitlab_state.json",
    start_url: "__GITLAB__",
    require_login: true,
    require_reset: false,
    eval: evaluation,
    evaluator: { privateRule: "EVALUATOR_ONLY_RULE" },
    oracle: { expected: "EVALUATOR_ONLY_ORACLE" },
    gold: "EVALUATOR_ONLY_GOLD",
    want: "EVALUATOR_ONLY_WANT",
    webarena: {
      sourceTask: {
        task_id: 751,
        sites: ["gitlab"],
        require_login: true,
        storage_state: "./.auth/gitlab_state.json",
        start_url: "__GITLAB__",
        require_reset: false,
        intent_template_id: 2100,
        eval: evaluation,
      },
    },
    source: {
      dataset: "web-arena-x/webarena",
      revision: "official-revision",
      split: "test",
      sourceTaskId: 751,
    },
  };
}

test("public selected tasks retain provenance but omit prompts and evaluator metadata", () => {
  const publicBatch = publicSelectedBatch([
    privateWebArenaTask(),
    {
      id: "swebench-secret-separation",
      family: "swe-bench",
      category: "coding",
      turns: ["Fix the public issue description."],
      swebench: {
        instanceId: "owner__repo-1",
        repo: "owner/repo",
        baseCommit: "abc123",
        failToPass: ["EVALUATOR_ONLY_FAIL_TO_PASS"],
        passToPass: ["EVALUATOR_ONLY_PASS_TO_PASS"],
        testPatch: "EVALUATOR_ONLY_TEST_PATCH",
      },
    },
    {
      id: "tau2-secret-separation-hash",
      family: "tau2-telecom",
      category: "tool-call",
      turns: ["Help with the public support request."],
      tau2: {
        sourceTaskId: tau2StateBearingTaskId,
        sourceCommit: "public-source-commit",
      },
    },
  ]);

  const serialized = JSON.stringify(publicBatch);
  for (const secret of [
    exactAnswer,
    rawAnnotation,
    "EVALUATOR_ONLY_RULE",
    "EVALUATOR_ONLY_ORACLE",
    "EVALUATOR_ONLY_GOLD",
    "EVALUATOR_ONLY_WANT",
    "EVALUATOR_ONLY_FAIL_TO_PASS",
    "EVALUATOR_ONLY_PASS_TO_PASS",
    "EVALUATOR_ONLY_TEST_PATCH",
    tau2StateBearingTaskId,
  ]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  for (const evaluatorKey of ["eval", "evaluator", "oracle", "gold", "want", "reference_answers", "reference_answer_raw_annotation", "testPatch", "failToPass", "passToPass"]) {
    assert.equal(serialized.includes(`"${evaluatorKey}"`), false, evaluatorKey);
  }

  assert.equal(publicBatch[0].turns, undefined);
  assert.equal(publicBatch[0].sourcePrompt, undefined);
  assert.deepEqual(publicBatch[0].source, {
    dataset: "web-arena-x/webarena",
    revision: "official-revision",
    split: "test",
    sourceTaskId: 751,
  });
  assert.equal(publicBatch[0].webarena.sourceTask.task_id, 751);
  assert.match(publicBatch[0].fingerprints.materialTaskSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(publicBatch[1].swebench, {
    instanceId: "owner__repo-1",
    repo: "owner/repo",
    baseCommit: "abc123",
  });
  assert.deepEqual(publicBatch[2].tau2, { sourceCommit: "public-source-commit" });
  assert.match(publicBatch[2].fingerprints.materialTaskSha256, /^[a-f0-9]{64}$/u);
});

test("run-cycle publishes redacted evidence while batch-drive receives the private evaluator spec", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-cycle-secret-separation-"));
  try {
    const runDir = resolve(root, "runs", "privacy-cycle");
    const inputSpecPath = resolve(root, "input-spec.json");
    const corpusPath = resolve(root, "corpus.json");
    const fakeBin = resolve(root, "bin");
    const capturedArgsPath = resolve(root, "batch-args.txt");
    const capturedSpecPath = resolve(root, "batch-private-spec.json");
    mkdirSync(fakeBin);
    writeFileSync(inputSpecPath, `${JSON.stringify([privateWebArenaTask()], null, 2)}\n`);
    writeFileSync(corpusPath, "[]\n");

    const fakeNodePath = resolve(fakeBin, "node");
    writeFileSync(fakeNodePath, [
      "#!/bin/sh",
      "set -eu",
      "printf '%s\\n' \"$@\" > \"$FAKE_NODE_ARGS\"",
      "cp \"$2\" \"$FAKE_NODE_SPEC\"",
      "printf '%s\\n' '{\"label\":\"privacy-cycle\",\"status\":\"completed\",\"results\":[]}'",
    ].join("\n"));
    chmodSync(fakeNodePath, 0o755);

    const run = spawnSync(process.execPath, [
      resolve(import.meta.dirname, "run-cycle.mjs"),
      "--spec",
      inputSpecPath,
      "--corpus",
      corpusPath,
      "--label",
      "privacy-cycle",
      "--backend",
      "test",
      "--no-readiness",
      "--no-preflight",
      "--allow-concurrent",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        TUI_SIM_RUN_DIR: runDir,
        OMEGA_BIN: "/usr/bin/true",
        FAKE_NODE_ARGS: capturedArgsPath,
        FAKE_NODE_SPEC: capturedSpecPath,
      },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const publicSelected = JSON.parse(readFileSync(resolve(runDir, "selected-batch.json"), "utf8"));
    const privateSelected = JSON.parse(readFileSync(resolve(runDir, ".private", "selected-batch.json"), "utf8"));
    const capturedPrivateSelected = JSON.parse(readFileSync(capturedSpecPath, "utf8"));
    const cycle = JSON.parse(readFileSync(resolve(runDir, "cycle.json"), "utf8"));
    const childArgs = readFileSync(capturedArgsPath, "utf8").trim().split("\n");

    assert.equal(childArgs[1], resolve(runDir, ".private", "selected-batch.json"));
    assert.deepEqual(capturedPrivateSelected, privateSelected);
    assert.deepEqual(privateSelected[0].webarena.sourceTask.eval.reference_answers.must_include, [exactAnswer]);
    assert.equal(privateSelected[0].webarena.sourceTask.eval.reference_answer_raw_annotation, rawAnnotation);
    assert.equal(evaluateWebArenaOfficialTask({ task: capturedPrivateSelected[0], answer: exactAnswer }).pass, true);

    for (const artifact of [publicSelected, cycle]) {
      const serialized = JSON.stringify(artifact);
      assert.equal(serialized.includes(exactAnswer), false);
      assert.equal(serialized.includes(rawAnnotation), false);
      assert.equal(serialized.includes("reference_answers"), false);
      assert.equal(serialized.includes("reference_answer_raw_annotation"), false);
    }
    assert.deepEqual(cycle.selected, publicSelected);
    assert.equal(publicSelected[0].turns, undefined);
    assert.equal(publicSelected[0].sourcePrompt, undefined);
    assert.equal(publicSelected[0].source.sourceTaskId, 751);
    assert.match(publicSelected[0].fingerprints.materialTaskSha256, /^[a-f0-9]{64}$/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
