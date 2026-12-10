import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  auditCorpusRecords,
  canonicalTaskPayload,
  corpusContentUniquenessGate,
} from "./corpus-content-audit.mjs";
import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";

const here = dirname(fileURLToPath(import.meta.url));

test("material fingerprint ignores ids and provenance but includes WebArena runtime and evaluator config", () => {
  const first = {
    id: "webarena-1",
    family: "webarena",
    source: { revision: "one", sourceTaskId: 1 },
    webarena: { sourceTask: {
      task_id: 1,
      intent_template_id: 99,
      intent: "Change the order status",
      start_url: "__SHOPPING_ADMIN__/one",
      storage_state: "./.auth/admin.json",
      eval: { eval_types: ["program_html"], program_html: [{ locator: "#status", required_contents: { exact: "done" } }] },
    } },
  };
  const reordered = {
    source: { revision: "two", sourceTaskId: 200 },
    webarena: { sourceTask: {
      eval: { program_html: [{ required_contents: { exact: "done" }, locator: "#status" }], eval_types: ["program_html"] },
      storage_state: "./.auth/admin.json",
      start_url: "__SHOPPING_ADMIN__/one",
      intent: "Change the order status",
      intent_template_id: 1234,
      task_id: 200,
    } },
    family: "webarena",
    id: "renamed",
  };
  const changedRuntime = {
    ...reordered,
    webarena: { sourceTask: { ...reordered.webarena.sourceTask, start_url: "__SHOPPING_ADMIN__/two" } },
  };

  assert.equal(canonicalTaskPayload(first), canonicalTaskPayload(reordered));
  assert.equal(materialTaskFingerprint(first), materialTaskFingerprint(reordered));
  assert.notEqual(materialTaskFingerprint(first), materialTaskFingerprint(changedRuntime));
});

test("SWE-bench and Tau2 source identities cannot manufacture material uniqueness", () => {
  const swe = {
    id: "swebench-a",
    family: "swe-bench-train",
    sourcePrompt: "Fix the parser",
    swebench: { instanceId: "a", repo: "org/repo", baseCommit: "abc", failToPass: ["test_parser"] },
    source: { revision: "locked", sourceTaskId: "a" },
  };
  const renamedSwe = {
    ...swe,
    id: "swebench-b",
    swebench: { ...swe.swebench, instanceId: "b" },
    source: { revision: "different-provenance", sourceTaskId: "b" },
  };
  assert.equal(materialTaskFingerprint(swe), materialTaskFingerprint(renamedSwe));
  assert.notEqual(
    materialTaskFingerprint(swe),
    materialTaskFingerprint({ ...renamedSwe, swebench: { ...renamedSwe.swebench, baseCommit: "def" } }),
  );

  const tau = {
    id: "tau-a",
    family: "tau2-telecom",
    turns: ["Help me"],
    tau2: {
      runtime: { kind: "tau2-native-runtime/v1", policyType: "manual", soloMode: false },
      sourceCommit: "abc",
      sourceTaskId: "a",
      sourceTask: {
        id: "a",
        user_scenario: { instructions: { reason_for_call: "Help me" } },
        initial_state: { roaming: false },
        evaluation_criteria: { actions: [{ action_id: "action-a", name: "toggle", arguments: {} }] },
      },
    },
  };
  const renamedTau = {
    ...tau,
    id: "tau-b",
    tau2: {
      ...tau.tau2,
      sourceTaskId: "b",
      sourceTask: {
        ...tau.tau2.sourceTask,
        id: "b",
        evaluation_criteria: { actions: [{ action_id: "renamed-action", name: "toggle", arguments: {} }] },
      },
    },
  };
  assert.equal(materialTaskFingerprint(tau), materialTaskFingerprint(renamedTau));
  assert.notEqual(
    materialTaskFingerprint(tau),
    materialTaskFingerprint({ ...renamedTau, tau2: { ...renamedTau.tau2, sourceTask: { ...renamedTau.tau2.sourceTask, initial_state: { roaming: true } } } }),
  );
  assert.notEqual(
    materialTaskFingerprint(tau),
    materialTaskFingerprint({
      ...renamedTau,
      tau2: {
        ...renamedTau.tau2,
        sourceTask: {
          ...renamedTau.tau2.sourceTask,
          evaluation_criteria: { actions: [{ action_id: "renamed-action", name: "toggle", arguments: { force: true } }] },
        },
      },
    }),
  );
  assert.notEqual(
    materialTaskFingerprint(tau),
    materialTaskFingerprint({ ...renamedTau, tau2: { ...renamedTau.tau2, sourceCommit: "def" } }),
  );
});

test("content audit reports duplicate material execution semantics and per-family counts", () => {
  const audit = auditCorpusRecords([
    {
      id: "tau2-telecom-2",
      family: "tau2-telecom",
      turns: ["same task"],
      metadata: { b: 2, a: 1 },
    },
    {
      metadata: { a: 1, b: 2 },
      turns: ["same task"],
      family: "tau2-telecom",
      id: "tau2-telecom-1",
    },
    {
      id: "browser-1",
      family: "browser",
      turns: ["different task"],
    },
  ]);

  assert.equal(audit.totalRecords, 3);
  assert.equal(audit.uniqueIds, 3);
  assert.equal(audit.uniquePayloads, 2);
  assert.equal(audit.duplicatePayloadRecords, 1);
  assert.equal(audit.duplicatePayloadGroups, 1);
  assert.equal(audit.recordsInDuplicatePayloadGroups, 2);
  assert.deepEqual(audit.byFamily, {
    browser: {
      totalRecords: 1,
      uniqueMaterialFingerprints: 1,
      duplicateMaterialRecords: 0,
      uniquePayloads: 1,
      duplicatePayloadRecords: 0,
    },
    "tau2-telecom": {
      totalRecords: 2,
      uniqueMaterialFingerprints: 1,
      duplicateMaterialRecords: 1,
      uniquePayloads: 1,
      duplicatePayloadRecords: 1,
    },
  });
  assert.deepEqual(
    audit.largestDuplicatePayloadGroups[0].sampleIds,
    ["tau2-telecom-1", "tau2-telecom-2"],
  );

  const gate = corpusContentUniquenessGate(audit, { minimumUniquePayloads: 2 });
  assert.equal(gate.status, "missing", "duplicates fail even when the minimum unique count is met");
  assert.match(gate.evidence.failureReasons.join(" "), /1 corpus record\(s\) duplicate material execution semantics/);
});

test("content uniqueness gate rejects duplicate ids independently of payloads", () => {
  const audit = auditCorpusRecords([
    { id: "same-id", family: "one", turns: ["first"] },
    { id: "same-id", family: "one", turns: ["second"] },
  ]);
  const gate = corpusContentUniquenessGate(audit, { minimumUniquePayloads: 2 });

  assert.equal(audit.uniquePayloads, 2);
  assert.equal(audit.duplicateIdRecords, 1);
  assert.deepEqual(audit.duplicateIdSamples, [{ id: "same-id", count: 2 }]);
  assert.equal(gate.status, "missing");
  assert.match(gate.evidence.failureReasons.join(" "), /reuse an id/);
});

test("content uniqueness gate passes an all-unique corpus at the minimum", () => {
  const audit = auditCorpusRecords([
    { id: "task-1", family: "fixture", turns: ["one"] },
    { id: "task-2", family: "fixture", turns: ["two"] },
    { id: "task-3", family: "fixture", turns: ["three"] },
  ]);
  const gate = corpusContentUniquenessGate(audit, { minimumUniquePayloads: 3 });

  assert.equal(audit.uniqueIds, 3);
  assert.equal(audit.uniquePayloads, 3);
  assert.equal(audit.duplicatePayloadRecords, 0);
  assert.equal(gate.status, "pass");
  assert.deepEqual(gate.evidence.failureReasons, []);
});

test("objective audit cannot complete when corpus payloads are duplicated", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-corpus-audit-"));
  const corpusPath = resolve(root, "corpus.json");
  const runsDir = resolve(root, "runs");
  mkdirSync(runsDir);
  writeFileSync(corpusPath, JSON.stringify([
    { id: "duplicate-1", family: "fixture", turns: ["same payload"] },
    { id: "duplicate-2", family: "fixture", turns: ["same payload"] },
  ]));

  try {
    const run = spawnSync(process.execPath, [
      resolve(here, "objective-audit.mjs"),
      "--json",
      "--corpus",
      corpusPath,
      "--runs-dir",
      runsDir,
    ], {
      cwd: here,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
    });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const objective = JSON.parse(run.stdout);
    const requirement = objective.requirements.find((item) => item.id === "benchlm_10k_corpus");
    const gate = objective.gates.find((item) => item.id === "corpus_content_uniqueness");

    assert.equal(objective.complete, false);
    assert.notEqual(requirement.status, "pass");
    assert.equal(requirement.evidence.uniqueIds, 2);
    assert.equal(requirement.evidence.uniquePayloads, 1);
    assert.equal(requirement.evidence.contentUniqueness.uniqueIds, 2);
    assert.equal(requirement.evidence.contentUniqueness.uniquePayloads, 1);
    assert.equal(gate.status, "missing");
    assert.ok(objective.missingOrBlocked.includes("benchlm_10k_corpus"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
