import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  applyFamilyCap,
  buildCorpus,
  sweBenchCacheFileName,
  sweBenchParquetCacheFileName,
  webArenaCacheFileName,
} from "./build-corpus-10k.mjs";
import { auditCorpusRecords } from "./corpus-content-audit.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function git(cwd, args) {
  const run = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return run.stdout.trim();
}

function sweRow(index, prefix) {
  return {
    repo: "fixture/repo",
    instance_id: `${prefix}-${index}`,
    base_commit: createHash("sha1").update(`${prefix}-commit-${index}`).digest("hex"),
    problem_statement: index === 0 && prefix === "test"
      ? `Preserve this full source prompt:\n${"x".repeat(6_000)}`
      : `Fix distinct ${prefix} issue ${index}`,
    hints_text: "",
    created_at: "2024-01-01",
    version: "1.0",
    FAIL_TO_PASS: JSON.stringify([`tests/test_${prefix}_${index}.py::test_case`]),
    PASS_TO_PASS: JSON.stringify(["tests/test_existing.py::test_existing"]),
    environment_setup_commit: "",
    test_patch: `diff --git a/test_${index}.py b/test_${index}.py\n`,
  };
}

function writeSwePage(path, rows) {
  writeFileSync(path, JSON.stringify({
    num_rows_total: rows.length,
    rows: rows.map((row, row_idx) => ({ row_idx, row })),
  }));
}

test("offline locked rebuild is byte-identical, retires train filler, and yields the emergent gradeable total", async () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-corpus-build-"));
  const cacheDir = resolve(root, "cache");
  const tauCheckout = resolve(root, "tau2");
  const tauTasksDir = resolve(tauCheckout, "data/tau2/domains/telecom");
  const outOne = resolve(root, "out-one");
  const outTwo = resolve(root, "out-two");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(tauTasksDir, { recursive: true });
  mkdirSync(outOne);
  mkdirSync(outTwo);

  const tauBaseIds = Array.from({ length: 114 }, (_, index) => `tau-base-${String(index).padStart(3, "0")}`);
  const tauRows = tauBaseIds.map((id, index) => ({
    id,
    description: { purpose: `Native task ${index}`, relevant_policies: null, notes: null },
    user_scenario: {
      persona: index % 3 === 0 ? null : index % 3 === 1 ? "Easy" : "Hard",
      instructions: {
        domain: "telecom",
        reason_for_call: "My mobile data is not working.",
        known_info: `I am fixture user ${index} and I am abroad.`,
        task_instructions: "Ground responses in native user-device tool results.",
      },
    },
    initial_state: {
      initialization_data: null,
      initialization_actions: [{ env_type: "user", func_name: "set_fixture_state", arguments: { index } }],
      message_history: null,
    },
    evaluation_criteria: {
      actions: [{ action_id: `fixture_action_${index}`, requestor: "user", name: "resolve_fixture", arguments: { index } }],
      env_assertions: [{ env_type: "user", func_name: "assert_fixture", arguments: { index }, assert_value: true }],
      reward_basis: ["ENV_ASSERTION", "ACTION"],
    },
  }));
  tauRows.push({
    id: "unsupported",
    user_scenario: { instructions: { reason_for_call: "This runtime is unavailable." } },
    initial_state: {},
    evaluation_criteria: {},
  });
  const tauBytes = Buffer.from(JSON.stringify(tauRows, null, 2));
  const tauSplit = {
    small: tauBaseIds.slice(0, 20),
    train: tauBaseIds.slice(0, 74),
    test: tauBaseIds.slice(74),
    full: tauRows.map((task) => task.id),
    base: tauBaseIds,
  };
  const tauSplitBytes = Buffer.from(JSON.stringify(tauSplit, null, 2));
  const runtimeArtifacts = [
    ["db.toml", "[customers]\nfixture = true\n"],
    ["user_db.toml", "[surroundings]\nfixture = true\n"],
    ["main_policy.md", "Fixture native telecom policy.\n"],
    ["tech_support_manual.md", "Fixture native support manual.\n"],
  ];
  writeFileSync(resolve(tauTasksDir, "tasks.json"), tauBytes);
  writeFileSync(resolve(tauTasksDir, "split_tasks.json"), tauSplitBytes);
  for (const [name, contents] of runtimeArtifacts) writeFileSync(resolve(tauTasksDir, name), contents);
  git(tauCheckout, ["init", "-q"]);
  git(tauCheckout, ["add", "."]);
  git(tauCheckout, ["-c", "user.name=Corpus Test", "-c", "user.email=corpus@example.invalid", "commit", "-qm", "fixture"]);
  const tauCommit = git(tauCheckout, ["rev-parse", "HEAD"]);

  const webRows = [0, 1].map((task_id) => ({
    task_id,
    intent_template_id: task_id + 10,
    sites: ["shopping_admin"],
    require_login: true,
    storage_state: "./.auth/shopping_admin_state.json",
    start_url: "__SHOPPING_ADMIN__/orders",
    geolocation: null,
    intent_template: "Update the order",
    instantiation_dict: { order: 42 },
    intent: "Update order 42 to complete",
    require_reset: true,
    eval: {
      eval_types: ["program_html"],
      reference_answers: { exact_match: "complete" },
      program_html: [{ url: "__SHOPPING_ADMIN__/orders/42", locator: "#status", required_contents: { exact: "complete" } }],
    },
  }));
  const webBytes = Buffer.from(JSON.stringify(webRows, null, 2));
  // 400 gradeable test rows keeps every family under the 25% diversity cap
  // (tau2 114 / total 515 = 22%). The train split is retired (ungradeable filler):
  // a small train fixture remains only to satisfy the lock schema; it is never
  // consumed into the corpus.
  const testRows = Array.from({ length: 400 }, (_, index) => sweRow(index, "test"));
  const trainRows = Array.from({ length: 5 }, (_, index) => sweRow(index, "train"));
  const testParquet = Buffer.from("fixture test parquet bytes");
  const trainParquet = Buffer.from("fixture train parquet bytes");
  const lock = {
    schemaVersion: 1,
    corpus: { records: 10_000 },
    sources: {
      tau2: {
        commit: tauCommit,
        checkout: "tau2",
        taskSet: {
          path: "data/tau2/domains/telecom/tasks.json",
          sha256: sha256(tauBytes),
        },
        taskSplit: {
          path: "data/tau2/domains/telecom/split_tasks.json",
          sha256: sha256(tauSplitBytes),
          name: "base",
          records: 114,
        },
        runtimeFiles: runtimeArtifacts.map(([name, contents]) => ({
          path: `data/tau2/domains/telecom/${name}`,
          sha256: sha256(contents),
        })),
        runtime: {
          kind: "tau2-native-runtime/v1",
          domain: "telecom",
          policyType: "manual",
          soloMode: false,
          fixtureKind: "omega-tui-sim-tool-fixture/v2",
          stateKind: "tau2-native-runtime-state/v1",
          oracleKind: "tau2-native-oracle/v1",
        },
      },
      webarena: {
        commit: "fixture-webarena-commit",
        url: "https://offline.invalid/webarena.json",
        sha256: sha256(webBytes),
        records: webRows.length,
      },
      swebench: {
        dataset: "fixture/SWE-bench",
        revision: "fixture-swebench-revision",
        config: "default",
        rowsApi: "https://offline.invalid/rows",
        pageSize: 10_000,
        splits: {
          test: { records: testRows.length, parquetPath: "data/test.parquet", parquetSha256: sha256(testParquet) },
          train: { records: trainRows.length, parquetPath: "data/train.parquet", parquetSha256: sha256(trainParquet) },
        },
      },
    },
  };
  const lockPath = resolve(root, "corpus-sources.lock.json");
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  writeFileSync(resolve(cacheDir, webArenaCacheFileName(lock.sources.webarena)), webBytes);
  writeFileSync(resolve(cacheDir, sweBenchParquetCacheFileName(lock.sources.swebench, "test")), testParquet);
  writeFileSync(resolve(cacheDir, sweBenchParquetCacheFileName(lock.sources.swebench, "train")), trainParquet);
  writeSwePage(resolve(cacheDir, sweBenchCacheFileName(lock.sources.swebench, "test", 0)), testRows);
  writeSwePage(resolve(cacheDir, sweBenchCacheFileName(lock.sources.swebench, "train", 0)), trainRows);
  writeFileSync(resolve(outOne, "bench-corpus.json"), JSON.stringify([{ id: "must-not-be-reused", turns: ["fake"] }]));
  writeFileSync(resolve(outTwo, "bench-corpus.json"), JSON.stringify([{ id: "different-decoy", turns: ["fake"] }]));

  try {
    // capFraction:1 disables the diversity cap so this fixture (3 unbalanced
    // families) can assert the raw family builders + train retirement; the cap
    // trigger path has its own focused unit test below.
    await buildCorpus({ root, outDir: outOne, lockPath, cacheDir, offline: true, capFraction: 1 });
    await buildCorpus({ root, outDir: outTwo, lockPath, cacheDir, offline: true, capFraction: 1 });
    const corpusOne = readFileSync(resolve(outOne, "corpus-10k.json"));
    const corpusTwo = readFileSync(resolve(outTwo, "corpus-10k.json"));
    const summaryOne = readFileSync(resolve(outOne, "corpus-10k.summary.json"));
    const summaryTwo = readFileSync(resolve(outTwo, "corpus-10k.summary.json"));
    assert.deepEqual(corpusOne, corpusTwo);
    assert.deepEqual(summaryOne, summaryTwo);

    const corpus = JSON.parse(corpusOne);
    const summary = JSON.parse(summaryOne);
    const audit = auditCorpusRecords(corpus);
    // Emergent total: 1 webarena + 114 tau2 + 400 swe-bench test (train retired).
    const expectedTotal = 1 + 114 + 400;
    assert.equal(corpus.length, expectedTotal);
    assert.equal(summary.total, expectedTotal);
    assert.equal(audit.uniqueIds, expectedTotal);
    assert.equal(audit.uniqueMaterialFingerprints, expectedTotal);
    assert.equal(summary.byFamily.webarena, 1, "duplicate WebArena source ids do not create diversity");
    assert.equal(summary.byFamily["tau2-telecom"], 114);
    assert.equal(summary.byFamily["swe-bench"], 400);
    assert.equal(summary.byFamily["swe-bench-train"], undefined, "ungradeable train filler is retired");
    assert.equal(summary.duplicateCandidatesRemoved.webarena, 1);
    assert.equal(summary.sourceRowsConsumed.tau2, 114);
    assert.equal(summary.sourceRowsConsumed.swebenchTest, 400);
    assert.equal(summary.sourceRowsConsumed.swebenchTrain, 0);
    assert.equal(summary.sources.swebench.verifiedParquets.test.sha256, sha256(testParquet));
    assert.equal(summary.sources.swebench.verifiedParquets.train, undefined, "train parquet is no longer verified/consumed");
    // Cap disabled in this fixture; largest family is swe-bench, unmodified.
    assert.equal(summary.composition.familyCap.applied, false);
    assert.equal(summary.composition.familyCap.largestFamily.family, "swe-bench");
    assert.equal(summary.composition.familyCap.largestFamily.records, 400);
    assert.deepEqual(summary.composition.blockedFamilies, {}, "no blocked families registered in this fixture lock");
    assert.match(summary.builder.sha256, /^[0-9a-f]{64}$/u);
    assert.ok(corpus.find((task) => task.id === "swebench-test-0").sourcePrompt.length > 6_000);
    assert.match(corpus.find((task) => task.id === "swebench-test-0").turns[0], /Target regression tests include: tests\/test_test_0\.py::test_case\./u);
    const webTask = corpus.find((task) => task.family === "webarena");
    assert.deepEqual(webTask.webarena.sourceTask, webRows[0]);
    assert.deepEqual(webTask.eval, webRows[0].eval);
    const tauTasks = corpus.filter((task) => task.family === "tau2-telecom");
    assert.equal(new Set(tauTasks.map((task) => task.tau2.sourceTaskId)).size, 114);
    assert.ok(tauTasks.every((task) => task.tau2.taskSplit === "base"));
    assert.ok(tauTasks.every((task) => task.tau2.splitMembership.includes("base")));
    assert.ok(tauTasks.every((task) => task.tau2.runtime.kind === "tau2-native-runtime/v1"));
    assert.deepEqual(tauTasks[37].tau2.initialState, tauRows[37].initial_state);
    assert.deepEqual(tauTasks[37].tau2.evaluationCriteria, tauRows[37].evaluation_criteria);
    assert.deepEqual(tauTasks[37].tau2.sourceTask, tauRows[37]);
    assert.equal(corpus.some((task) => task.id === "must-not-be-reused" || task.id === "different-decoy"), false);

    writeFileSync(resolve(tauTasksDir, "main_policy.md"), "tampered runtime policy\n");
    await assert.rejects(
      buildCorpus({ root, outDir: resolve(root, "tampered-out"), lockPath, cacheDir, offline: true }),
      /Tau2 runtime artifact .*main_policy\.md sha256 mismatch/,
    );

    writeFileSync(resolve(tauTasksDir, "main_policy.md"), runtimeArtifacts.find(([name]) => name === "main_policy.md")[1]);
    writeFileSync(resolve(cacheDir, sweBenchParquetCacheFileName(lock.sources.swebench, "test")), "tampered parquet");
    await assert.rejects(
      buildCorpus({ root, outDir: resolve(root, "tampered-parquet-out"), lockPath, cacheDir, offline: true }),
      /SWE-bench test parquet sha256 mismatch/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("diversity cap deterministically down-samples an over-represented family with category spread", () => {
  // 800 of family "big" (categories a/b/c/d), plus small balanced families.
  const cats = ["a", "b", "c", "d"];
  const big = Array.from({ length: 800 }, (_, index) => ({
    id: `big-${index}`,
    family: "big",
    category: cats[index % cats.length],
    turns: [`big task ${index}`],
  }));
  const small = Array.from({ length: 100 }, (_, index) => ({
    id: `small-${index}`,
    family: "small",
    category: "coding",
    turns: [`small task ${index}`],
  }));
  const records = [...big, ...small]; // 900 total; big = 88.9%
  const seed = 0x0e11a5ed;

  const first = applyFamilyCap(records.slice(), 0.25, seed);
  const second = applyFamilyCap(records.slice(), 0.25, seed);

  const expectedCap = Math.floor(900 * 0.25); // 225
  const countBy = (rows, family) => rows.filter((row) => row.family === family).length;

  assert.equal(first.capApplied, true);
  assert.equal(first.cap, expectedCap);
  assert.equal(countBy(first.records, "big"), expectedCap, "over-cap family is trimmed to the cap");
  assert.equal(countBy(first.records, "small"), 100, "under-cap families are untouched");
  assert.equal(first.trimmed.big, 800 - expectedCap);

  // Deterministic for a given (records, seed): identical selected id set.
  const firstBigIds = first.records.filter((r) => r.family === "big").map((r) => r.id).sort();
  const secondBigIds = second.records.filter((r) => r.family === "big").map((r) => r.id).sort();
  assert.deepEqual(firstBigIds, secondBigIds);

  // Full category spread is preserved (all 4 categories still represented).
  const keptCats = new Set(first.records.filter((r) => r.family === "big").map((r) => r.category));
  assert.deepEqual([...keptCats].sort(), cats);

  // A different seed selects a different subset (still capped, still all categories).
  const other = applyFamilyCap(records.slice(), 0.25, seed ^ 0x1234);
  const otherBigIds = other.records.filter((r) => r.family === "big").map((r) => r.id).sort();
  assert.equal(countBy(other.records, "big"), expectedCap);
  assert.notDeepEqual(otherBigIds, firstBigIds);

  // Balanced corpora (5 families x 20 = 20% each) are a no-op.
  const balanced = [];
  for (let f = 0; f < 5; f++) {
    for (let index = 0; index < 20; index++) {
      balanced.push({ id: `f${f}-${index}`, family: `fam${f}`, category: "coding", turns: [`t${f}-${index}`] });
    }
  }
  const noop = applyFamilyCap(balanced.slice(), 0.25, seed);
  assert.equal(noop.capApplied, false);
  assert.equal(noop.records.length, balanced.length);
});

// ---------------------------------------------------------------------------
// Honest-completeness controls: source drift is EXCLUDED by exact declaration,
// and an absent gated source leaves a self-describing hole. Neither may ever
// happen silently, and neither may be forced by editing a pin.
// ---------------------------------------------------------------------------

function terminalBenchMaterialHash(taskDir) {
  return sha256(["instruction.md", "task.toml", "tests/test.sh"]
    .map((file) => `${file}\n${sha256(readFileSync(resolve(taskDir, file)))}\n`)
    .join(""));
}

function writeTerminalBenchTask(datasetRoot, id, testBody) {
  const taskDir = resolve(datasetRoot, id);
  mkdirSync(resolve(taskDir, "tests"), { recursive: true });
  writeFileSync(resolve(taskDir, "instruction.md"), `Do the ${id} task.\n`);
  writeFileSync(
    resolve(taskDir, "task.toml"),
    `[verifier]\ntimeout_sec = 30\n[agent]\ntimeout_sec = 30\n[environment]\ndocker_image = "example/${id}:latest"\n`,
  );
  writeFileSync(resolve(taskDir, "tests", "test.sh"), testBody);
  return taskDir;
}

/**
 * Smallest lock+cache that satisfies validateLock, so these tests exercise the
 * real buildCorpus rather than a stub. Optionally registers a Terminal-Bench
 * dataset and/or a gated GAIA source.
 */
function makeCompletenessFixture({ terminalBench = false, gaia = false } = {}) {
  const root = mkdtempSync(resolve(tmpdir(), "omega-corpus-completeness-"));
  const cacheDir = resolve(root, "cache");
  const tauCheckout = resolve(root, "tau2");
  const tauTasksDir = resolve(tauCheckout, "data/tau2/domains/telecom");
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(tauTasksDir, { recursive: true });

  const tauIds = ["tau-a", "tau-b", "tau-c"];
  const tauRows = tauIds.map((id, index) => ({
    id,
    description: { purpose: `Native task ${index}`, relevant_policies: null, notes: null },
    user_scenario: {
      persona: null,
      instructions: {
        domain: "telecom",
        reason_for_call: "My mobile data is not working.",
        known_info: `I am fixture user ${index}.`,
        task_instructions: "Ground responses in native user-device tool results.",
      },
    },
    initial_state: {
      initialization_data: null,
      initialization_actions: [{ env_type: "user", func_name: "set_fixture_state", arguments: { index } }],
      message_history: null,
    },
    evaluation_criteria: {
      actions: [{ action_id: `fixture_action_${index}`, requestor: "user", name: "resolve_fixture", arguments: { index } }],
      env_assertions: [{ env_type: "user", func_name: "assert_fixture", arguments: { index }, assert_value: true }],
      reward_basis: ["ENV_ASSERTION", "ACTION"],
    },
  }));
  const tauBytes = Buffer.from(JSON.stringify(tauRows, null, 2));
  const tauSplitBytes = Buffer.from(JSON.stringify({ base: tauIds, full: tauIds }, null, 2));
  const runtimeArtifacts = [
    ["db.toml", "[customers]\nfixture = true\n"],
    ["user_db.toml", "[surroundings]\nfixture = true\n"],
    ["main_policy.md", "Fixture native telecom policy.\n"],
    ["tech_support_manual.md", "Fixture native support manual.\n"],
  ];
  writeFileSync(resolve(tauTasksDir, "tasks.json"), tauBytes);
  writeFileSync(resolve(tauTasksDir, "split_tasks.json"), tauSplitBytes);
  for (const [name, contents] of runtimeArtifacts) writeFileSync(resolve(tauTasksDir, name), contents);
  git(tauCheckout, ["init", "-q"]);
  git(tauCheckout, ["add", "."]);
  git(tauCheckout, ["-c", "user.name=Corpus Test", "-c", "user.email=corpus@example.invalid", "commit", "-qm", "fixture"]);
  const tauCommit = git(tauCheckout, ["rev-parse", "HEAD"]);

  const webRows = [{
    task_id: 0,
    intent_template_id: 10,
    sites: ["shopping_admin"],
    require_login: true,
    storage_state: "./.auth/shopping_admin_state.json",
    start_url: "__SHOPPING_ADMIN__/orders",
    geolocation: null,
    intent_template: "Update the order",
    instantiation_dict: { order: 42 },
    intent: "Update order 42 to complete",
    require_reset: true,
    eval: { eval_types: ["program_html"], reference_answers: { exact_match: "complete" }, program_html: [] },
  }];
  const webBytes = Buffer.from(JSON.stringify(webRows, null, 2));
  const testRows = Array.from({ length: 4 }, (_, index) => sweRow(index, "test"));
  const trainRows = [sweRow(0, "train")];
  const testParquet = Buffer.from("fixture test parquet bytes");
  const trainParquet = Buffer.from("fixture train parquet bytes");

  // Two Terminal-Bench tasks; `drifted` is written, hashed, THEN mutated, so the
  // lock holds a hash the on-disk material genuinely no longer has.
  const terminalBenchTasks = {};
  if (terminalBench) {
    const datasetRoot = resolve(root, "terminal-bench-2-1");
    mkdirSync(datasetRoot, { recursive: true });
    const stable = writeTerminalBenchTask(datasetRoot, "stable-task", "#!/bin/sh\nexit 0\n");
    terminalBenchTasks["stable-task"] = terminalBenchMaterialHash(stable);
    const drifted = writeTerminalBenchTask(datasetRoot, "drifted-task", "#!/bin/sh\nexit 0\n");
    terminalBenchTasks["drifted-task"] = terminalBenchMaterialHash(drifted);
    writeFileSync(resolve(drifted, "tests", "test.sh"), "#!/bin/sh\necho upstream-drift\nexit 0\n");
  }

  const lock = {
    schemaVersion: 1,
    corpus: { records: 8 + (terminalBench ? 2 : 0) + (gaia ? 165 : 0) },
    sources: {
      tau2: {
        commit: tauCommit,
        checkout: "tau2",
        taskSet: { path: "data/tau2/domains/telecom/tasks.json", sha256: sha256(tauBytes) },
        taskSplit: {
          path: "data/tau2/domains/telecom/split_tasks.json",
          sha256: sha256(tauSplitBytes),
          name: "base",
          records: tauIds.length,
        },
        runtimeFiles: runtimeArtifacts.map(([name, contents]) => ({
          path: `data/tau2/domains/telecom/${name}`,
          sha256: sha256(contents),
        })),
        runtime: {
          kind: "tau2-native-runtime/v1",
          domain: "telecom",
          policyType: "manual",
          soloMode: false,
          fixtureKind: "omega-tui-sim-tool-fixture/v2",
          stateKind: "tau2-native-runtime-state/v1",
          oracleKind: "tau2-native-oracle/v1",
        },
      },
      webarena: {
        commit: "fixture-webarena-commit",
        url: "https://offline.invalid/webarena.json",
        sha256: sha256(webBytes),
        records: webRows.length,
      },
      swebench: {
        dataset: "fixture/SWE-bench",
        revision: "fixture-swebench-revision",
        config: "default",
        rowsApi: "https://offline.invalid/rows",
        pageSize: 10_000,
        splits: {
          test: { records: testRows.length, parquetPath: "data/test.parquet", parquetSha256: sha256(testParquet) },
          train: { records: trainRows.length, parquetPath: "data/train.parquet", parquetSha256: sha256(trainParquet) },
        },
      },
      ...(terminalBench
        ? {
          "terminal-bench-2-1": {
            dataset: "fixture/terminal-bench",
            version: "2.1",
            path: "terminal-bench-2-1",
            records: Object.keys(terminalBenchTasks).length,
            tasks: terminalBenchTasks,
          },
        }
        : {}),
      ...(gaia
        ? {
          "gaia-validation": {
            dataset: "gaia-benchmark/GAIA",
            revision: "682dd723ee1e1697e00360edccf2366dc8418dd9",
            split: "validation",
            records: 165,
            runnableRecords: 165,
            gated: true,
          },
        }
        : {}),
    },
  };
  const lockPath = resolve(root, "corpus-sources.lock.json");
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  writeFileSync(resolve(cacheDir, webArenaCacheFileName(lock.sources.webarena)), webBytes);
  writeFileSync(resolve(cacheDir, sweBenchParquetCacheFileName(lock.sources.swebench, "test")), testParquet);
  writeSwePage(resolve(cacheDir, sweBenchCacheFileName(lock.sources.swebench, "test", 0)), testRows);
  return { root, lockPath, cacheDir, expectedBase: webRows.length + tauIds.length + testRows.length };
}

test("Terminal-Bench source drift is excluded only by an exact quarantine, never silently", async () => {
  const fixture = makeCompletenessFixture({ terminalBench: true });
  const build = (outName, extra) => buildCorpus({
    root: fixture.root,
    outDir: resolve(fixture.root, outName),
    lockPath: fixture.lockPath,
    cacheDir: fixture.cacheDir,
    offline: true,
    capFraction: 1,
    ...extra,
  });
  try {
    // 1. Default: a mismatch still fails closed with the original message, so
    //    the fail-loud behaviour every existing caller relies on is unchanged.
    await assert.rejects(
      build("out-default"),
      /Terminal-Bench task drifted-task does not match its locked content hash/u,
    );

    // 2. A quarantine that names a lock-MATCHING task is itself an error; a
    //    stale quarantine can never quietly shrink the corpus.
    await assert.rejects(
      build("out-overbroad", { terminalBenchQuarantine: ["drifted-task", "stable-task"] }),
      /quarantine must name only mismatched tasks.*stable-task/su,
    );

    // 3. Quarantining only some mismatches still fails on the rest.
    await assert.rejects(
      build("out-empty", { terminalBenchQuarantine: [] }),
      /Terminal-Bench task drifted-task does not match its locked content hash/u,
    );

    // 4. The exact quarantine excludes exactly that task and records why.
    const { summary } = await build("out-exact", { terminalBenchQuarantine: ["drifted-task"] });
    assert.equal(summary.byFamily["terminal-bench"], 1, "only the lock-matching task is admitted");
    assert.equal(summary.total, fixture.expectedBase + 1);
    const completeness = summary.composition.completeness;
    assert.equal(completeness.complete, false, "an excluded task means the corpus is not complete");
    assert.equal(completeness.excludedTaskCount, 1);
    assert.equal(completeness.excludedTasks[0].id, "drifted-task");
    assert.equal(completeness.excludedTasks[0].reason, "content-hash-mismatch");
    assert.notEqual(
      completeness.excludedTasks[0].expectedSha256,
      completeness.excludedTasks[0].actualSha256,
      "both the locked and the observed digest are recorded, so the drift is auditable",
    );
    // The excluded task must not be smuggled in under any family.
    const corpus = JSON.parse(readFileSync(resolve(fixture.root, "out-exact", "corpus-10k.json"), "utf8"));
    assert.equal(corpus.some((task) => String(task.id).includes("drifted-task")), false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("an absent gated source must be declared, and leaves a self-describing hole", async () => {
  const fixture = makeCompletenessFixture({ gaia: true });
  const build = (outName, extra) => buildCorpus({
    root: fixture.root,
    outDir: resolve(fixture.root, outName),
    lockPath: fixture.lockPath,
    cacheDir: fixture.cacheDir,
    offline: true,
    capFraction: 1,
    ...extra,
  });
  try {
    // 1. Undeclared absence fails the build: a partial corpus is never silent.
    await assert.rejects(build("out-undeclared"), /GAIA staged material is missing/u);

    // 2. allowMissing may only name sources that exist in the lock.
    await assert.rejects(
      build("out-bogus", { allowMissing: ["not-a-real-source"] }),
      /--allow-missing names sources absent from the lock: not-a-real-source/u,
    );

    // 3. Declared absence builds, but marks itself incomplete and says why.
    const { summary } = await build("out-declared", { allowMissing: ["gaia-validation"] });
    assert.equal(summary.total, fixture.expectedBase);
    assert.equal(summary.sourceRowsConsumed.gaia, 0);
    const completeness = summary.composition.completeness;
    assert.equal(completeness.complete, false);
    assert.equal(completeness.missingSources.length, 1);
    const hole = completeness.missingSources[0];
    assert.equal(hole.lockKey, "gaia-validation");
    assert.equal(hole.dataset, "gaia-benchmark/GAIA");
    assert.equal(hole.gated, true);
    assert.equal(hole.records, 165, "the hole states exactly how many records are missing");
    assert.equal(hole.revision, "682dd723ee1e1697e00360edccf2366dc8418dd9", "the hole names the pin that would fill it");
    assert.match(hole.reason, /requires an HF token/u);
    assert.equal(completeness.missingSourceRecords, 165);
    assert.equal(completeness.shortfall, completeness.lockedCorpusRecords - summary.total);

    // 4. The hole travels with the corpus as its own artifact.
    const manifest = JSON.parse(
      readFileSync(resolve(fixture.root, "out-declared", "corpus-10k.completeness.json"), "utf8"),
    );
    assert.equal(manifest.complete, false);
    assert.equal(manifest.corpusSha256, summary.sha256, "the manifest is bound to the corpus it describes");
    assert.deepEqual(manifest.missingSources, completeness.missingSources);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("a fully-present corpus reports complete:true", async () => {
  const fixture = makeCompletenessFixture({});
  try {
    const { summary } = await buildCorpus({
      root: fixture.root,
      outDir: resolve(fixture.root, "out-full"),
      lockPath: fixture.lockPath,
      cacheDir: fixture.cacheDir,
      offline: true,
      capFraction: 1,
    });
    const completeness = summary.composition.completeness;
    assert.equal(completeness.complete, true, "no declared holes and no excluded tasks");
    assert.deepEqual(completeness.missingSources, []);
    assert.deepEqual(completeness.excludedTasks, []);
    assert.equal(completeness.builtRecords, summary.total);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});
