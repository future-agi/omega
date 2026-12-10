import assert from "node:assert/strict";
import test from "node:test";
import {
  publicSelectedBatch,
  publicSelectedTask,
} from "./public-selected-batch.mjs";
import { scanPublicArtifact } from "./public-result.mjs";

function syntheticTask() {
  return {
    id: "synthetic-webarena-task",
    category: "browser",
    family: "webarena",
    benchlmKey: "synthetic-key",
    runtime: "browser",
    timeout: 120_000,
    prompt: "synthetic hidden prompt",
    question: "synthetic hidden question",
    sourcePrompt: "synthetic hidden source prompt",
    turns: ["synthetic hidden first turn", "synthetic hidden second turn"],
    sites: ["shopping"],
    storage_state: "/synthetic/private/auth-state.json",
    start_url: "https://synthetic.invalid/private-start",
    require_login: true,
    require_reset: true,
    source: {
      dataset: "synthetic-dataset",
      revision: "revision-1",
      split: "test",
      sourceTaskId: 42,
      url: "https://synthetic.invalid/private-source",
      referenceAnswers: { exact_match: "synthetic source reference" },
    },
    webarena: {
      sourceTask: {
        task_id: 42,
        sites: ["shopping"],
        require_login: true,
        storage_state: "/synthetic/private/web-state.json",
        start_url: "https://synthetic.invalid/private-task-start",
        require_reset: true,
        intent_template_id: 7,
        eval: { reference_answers: { exact_match: "synthetic evaluator reference" } },
      },
    },
    swebench: {
      instanceId: "synthetic-instance",
      repo: "synthetic/repository",
      baseCommit: "base-commit",
      environmentSetupCommit: "setup-commit",
      version: "v1",
      test_patch: "synthetic hidden tests",
    },
    tau2: {
      sourceCommit: "source-commit",
      runtime: "synthetic-runtime",
      fixture: { payload: "synthetic private fixture" },
    },
    fixture: {
      payload: [{ misleadingName: "synthetic private fixture payload" }],
    },
    evaluator: {
      kind: "synthetic-private-evaluator/v1",
      pass: true,
      checks: [{ id: "exact_match", pass: true, evidence: { operand: "synthetic hidden operand" } }],
    },
    credentials: { token: "synthetic-task-token" },
  };
}

test("selected task publication omits prompts, auth state, fixtures, and evaluator payloads", () => {
  const output = publicSelectedTask(syntheticTask());
  assert.deepEqual(output, {
    id: "synthetic-webarena-task",
    category: "browser",
    family: "webarena",
    benchlmKey: "synthetic-key",
    runtime: "browser",
    timeout: 120_000,
    sites: ["shopping"],
    require_login: true,
    require_reset: true,
    source: {
      dataset: "synthetic-dataset",
      revision: "revision-1",
      split: "test",
      sourceTaskId: 42,
    },
    webarena: {
      sourceTask: {
        task_id: 42,
        sites: ["shopping"],
        require_login: true,
        require_reset: true,
        intent_template_id: 7,
      },
    },
    swebench: {
      instanceId: "synthetic-instance",
      repo: "synthetic/repository",
      baseCommit: "base-commit",
      environmentSetupCommit: "setup-commit",
      version: "v1",
    },
    tau2: {
      sourceCommit: "source-commit",
      runtime: "synthetic-runtime",
    },
    fingerprints: {
      materialTaskSha256: output.fingerprints.materialTaskSha256,
    },
  });
  assert.match(output.fingerprints.materialTaskSha256, /^[a-f0-9]{64}$/u);
  assert.equal(scanPublicArtifact(output, { kind: "selected-task" }).safe, true);

  const serialized = JSON.stringify(output);
  assert.doesNotMatch(serialized, /synthetic hidden|synthetic private|storage_state|start_url|reference|credential|fixture|prompt|question/iu);
});

test("selected batch projection drops nested private data even under neutral names", () => {
  const first = syntheticTask();
  first.report = {
    rows: [{ details: { left: "synthetic oracle operand", right: "synthetic agent operand" } }],
  };
  const second = {
    id: "synthetic-generic-task",
    category: "reasoning",
    family: "synthetic",
    harmless: [{ nested: { value: "synthetic hidden test content" } }],
    answer: "synthetic gold answer",
  };
  const output = publicSelectedBatch([first, second]);
  assert.equal(output.length, 2);
  assert.equal(Object.hasOwn(output[0], "report"), false);
  assert.equal(Object.hasOwn(output[1], "harmless"), false);
  assert.equal(Object.hasOwn(output[1], "answer"), false);
  assert.equal(scanPublicArtifact(output, { kind: "selected-batch" }).safe, true);
});

test("selected batch requires non-empty object input", () => {
  assert.throws(() => publicSelectedBatch([]), /non-empty JSON array/u);
  assert.throws(() => publicSelectedBatch([null]), /JSON object/u);
  assert.throws(() => publicSelectedTask([]), /JSON object/u);
});
