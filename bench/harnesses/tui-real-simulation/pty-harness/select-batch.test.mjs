import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CAMPAIGN_TASK_STATE_KIND } from "./batch-drive.mjs";
import {
  MATERIAL_TASK_FINGERPRINT_ALGORITHM,
  materialTaskEvidenceFingerprints,
  materialTaskFingerprint,
  sha256Hex,
  verifyMaterialTaskEvidenceBinding,
} from "./corpus-task-fingerprint.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const selectBatch = resolve(here, "select-batch.mjs");

test("selected WebArena specs retain reset, site, and private evaluator metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-webarena-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const privateRuns = resolve(root, "runs", ".private", "task");
    mkdirSync(privateRuns, { recursive: true });
    writeFileSync(resolve(privateRuns, "webarena-751.raw.txt"), "private evaluator artifact");
    writeFileSync(corpus, `${JSON.stringify([{
      id: "webarena-751",
      family: "webarena",
      category: "browser",
      longRunning: true,
      turns: ["Create a private project."],
      webarena: {
        sourceTask: {
          task_id: 751,
          sites: ["gitlab"],
          require_login: true,
          storage_state: "./.auth/gitlab_state.json",
          start_url: "__GITLAB__",
          require_reset: false,
          intent_template_id: 2100,
          eval: {
            eval_types: ["program_html"],
            program_html: [{ url: "__GITLAB__/project", locator: "document.title" }],
          },
        },
      },
    }], null, 2)}\n`);

    const run = spawnSync(process.execPath, [
      selectBatch,
      "4",
      "1",
      corpus,
      "--spec",
      "--skip-attempted",
      resolve(root, "runs"),
    ], {
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const [selected] = JSON.parse(run.stdout);
    assert.deepEqual(selected.sites, ["gitlab"]);
    assert.equal(selected.storage_state, "./.auth/gitlab_state.json");
    assert.equal(selected.start_url, "__GITLAB__");
    assert.equal(selected.require_login, true);
    assert.equal(selected.require_reset, false);
    assert.equal(selected.webarena.sourceTask.task_id, 751);
    assert.deepEqual(selected.webarena.sourceTask.eval.eval_types, ["program_html"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit site exclusions remove matching tasks without hardcoding a security taxonomy", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-exclude-site-"));
  try {
    const corpus = resolve(root, "corpus.json");
    writeFileSync(corpus, `${JSON.stringify([
      {
        id: "gitlab-task",
        family: "webarena",
        category: "browser",
        turns: ["Manage a repository."],
        sites: ["gitlab"],
        webarena: { sourceTask: { task_id: 1, sites: ["gitlab"] } },
      },
      {
        id: "shopping-task",
        family: "webarena",
        category: "browser",
        turns: ["Inspect an order."],
        sites: ["shopping_admin"],
        webarena: { sourceTask: { task_id: 2, sites: ["shopping_admin"] } },
      },
      {
        id: "coding-task",
        family: "swe-bench",
        category: "coding",
        turns: ["Fix a parser."],
      },
    ], null, 2)}\n`);

    const run = spawnSync(process.execPath, [
      selectBatch,
      "4",
      "2",
      corpus,
      "--spec",
      "--exclude-sites",
      "gitlab",
    ], { encoding: "utf8" });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const selected = JSON.parse(run.stdout);
    assert.equal(selected.length, 2);
    assert.deepEqual(new Set(selected.map((task) => task.id)), new Set(["shopping-task", "coding-task"]));
    assert.doesNotMatch(run.stdout, /gitlab-task/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runnable selection composes evaluator and factory capabilities without trusting raw filenames", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-runnable-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const runs = resolve(root, "runs");
    mkdirSync(resolve(runs, "prior"), { recursive: true });
    writeFileSync(resolve(runs, "prior", "attempted-admin.raw.txt"), "attempted");

    const stringMatch = {
      eval_types: ["string_match"],
      reference_answers: { exact_match: "expected" },
    };
    const webArenaTask = (id, sites, evaluation = stringMatch) => ({
      id,
      family: "webarena",
      category: "browser",
      turns: [`Synthetic task ${id}`],
      sites,
      webarena: {
        sourceTask: {
          sites,
          eval: evaluation,
        },
      },
    });
    writeFileSync(corpus, `${JSON.stringify([
      webArenaTask("unsupported-evaluator", ["shopping_admin"], {
        eval_types: ["program_html"],
        program_html: [],
      }),
      webArenaTask("unsupported-site", ["reddit"]),
      webArenaTask("ambiguous-site", ["shopping_admin", "gitlab"]),
      webArenaTask("attempted-admin", ["shopping_admin"]),
      webArenaTask("runnable-admin-a", ["shopping_admin"]),
      webArenaTask("runnable-admin-b", ["shopping_admin"]),
      // Gradeable: carries fail-to-pass directives the hidden-tests oracle can run.
      { id: "coding-task", family: "swe-bench", category: "coding", turns: ["Synthetic coding task"], swebench: { failToPass: ["test_a"] } },
      // Ungradeable: no test material at all (the swe-bench-train shape) — the
      // oracle fails every attempt by construction, so runnable selection skips it.
      { id: "ungradeable-train-task", family: "swe-bench-train", category: "coding", turns: ["Synthetic train task"], swebench: { failToPass: [] } },
      { id: "tool-task", family: "tau2", category: "tool-call", turns: ["Synthetic tool task"] },
    ], null, 2)}\n`);

    const run = spawnSync(process.execPath, [
      selectBatch,
      "7",
      "5",
      corpus,
      "--spec",
      "--runnable",
      "--skip-attempted",
      runs,
    ], { encoding: "utf8" });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const selected = JSON.parse(run.stdout);
    assert.equal(selected.length, 5);
    assert.deepEqual(
      new Set(selected.map((task) => task.id)),
      new Set(["attempted-admin", "runnable-admin-a", "runnable-admin-b", "coding-task", "tool-task"]),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("skip-attempted requires exact current-corpus identity and durable non-mock PTY proof", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-durable-attempt-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const runs = resolve(root, "runs");
    const prior = resolve(runs, "prior");
    mkdirSync(prior, { recursive: true });
    const tasks = [
      "durable",
      "stale-corpus",
      "setup-failure",
      "provider-failure",
      "missing-raw",
      "cycle-selection",
      "raw-filename",
    ].map((id) => ({
      id,
      family: "fixture",
      category: "research",
      prompt: `Public prompt for ${id}.`,
    }));
    const corpusBytes = `${JSON.stringify(tasks, null, 2)}\n`;
    const corpusSha256 = sha256Hex(corpusBytes);
    writeFileSync(corpus, corpusBytes);

    function rawReceipt(name, bytes = `raw PTY evidence for ${name}\n`) {
      writeFileSync(resolve(prior, name), bytes);
      return {
        path: name,
        sizeBytes: Buffer.byteLength(bytes),
        sha256: sha256Hex(bytes),
      };
    }

    function resultFor(task, overrides = {}) {
      const campaign = {
        kind: CAMPAIGN_TASK_STATE_KIND,
        selected: true,
        setup_failed: false,
        preflight_failed: false,
        provider_attempted: true,
        executed: true,
        evaluator_ran: true,
        accepted: true,
        retryable: false,
        deferred: false,
        provider: { backend: "codex", mock: false },
        raw_pty: rawReceipt(`${task.id}.raw`),
        ...overrides.campaign,
      };
      return {
        id: task.id,
        fingerprints: overrides.fingerprints ?? materialTaskEvidenceFingerprints(task, corpusSha256),
        campaign,
        verdict: { submitEchoed: true },
        diag: { providerError: false },
        summary: { taskOk: false, reason: "task-failed" },
        ...overrides.result,
      };
    }

    const results = [
      resultFor(tasks[0]),
      resultFor(tasks[1], {
        fingerprints: materialTaskEvidenceFingerprints(tasks[1], "ab".repeat(32)),
      }),
      resultFor(tasks[2], {
        campaign: { setup_failed: true, accepted: false, retryable: true, deferred: true },
      }),
      resultFor(tasks[3], {
        result: {
          diag: { providerError: true, errorSurfaced: "provider unavailable" },
          summary: { taskOk: false, reason: "provider-error" },
        },
      }),
      resultFor(tasks[4], {
        campaign: {
          raw_pty: {
            path: "does-not-exist.raw",
            sizeBytes: 10,
            sha256: "cd".repeat(32),
          },
        },
      }),
    ];
    writeFileSync(resolve(prior, "result.json"), `${JSON.stringify({ status: "completed", results }, null, 2)}\n`);
    writeFileSync(resolve(prior, "cycle.json"), `${JSON.stringify({
      status: "aborted-preflight",
      selected: [tasks[5]],
    }, null, 2)}\n`);
    writeFileSync(resolve(prior, `${tasks[6].id}.raw.txt`), "an unbound raw filename\n");

    const run = spawnSync(process.execPath, [
      selectBatch,
      "9",
      "6",
      corpus,
      "--spec",
      "--skip-attempted",
      runs,
    ], { encoding: "utf8" });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const selected = JSON.parse(run.stdout);
    assert.equal(selected.length, 6);
    assert.deepEqual(
      new Set(selected.map((task) => task.id)),
      new Set(tasks.slice(1).map((task) => task.id)),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("skip-attempted reads the durable ledger inside .private, so resume does not re-run finished work", () => {
  // REGRESSION. The traversal behind --skip-attempted skipped every `.private` directory,
  // which is where the authoritative durable ledger actually lives — and it is the only
  // copy whose evidence paths resolve, so the public mirror fingerprints to nothing. The
  // effect was total: a campaign with hundreds of finished tasks reported ZERO attempted,
  // resume re-ran everything, and the supervisor's "no selectable work remains" stop
  // condition could never fire.
  //
  // The pre-existing durable-attempt test missed this because it wrote its ledger to
  // `runs/prior/`, an ordinary subdirectory. This one writes to `runs/.private/`, the
  // layout batch-drive actually produces.
  const root = mkdtempSync(join(tmpdir(), "omega-select-private-ledger-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const runs = resolve(root, "runs");
    const ledgerDir = resolve(runs, ".private");
    mkdirSync(ledgerDir, { recursive: true });

    const tasks = ["finished-in-private", "still-outstanding"].map((id) => ({
      id,
      family: "fixture",
      category: "research",
      prompt: `Public prompt for ${id}.`,
    }));
    const corpusBytes = `${JSON.stringify(tasks, null, 2)}\n`;
    const corpusSha256 = sha256Hex(corpusBytes);
    writeFileSync(corpus, corpusBytes);

    // Evidence resolves against the run root, not the .private directory itself.
    const rawBytes = "raw PTY evidence for finished-in-private\n";
    writeFileSync(resolve(runs, "finished-in-private.raw"), rawBytes);

    const durable = {
      id: tasks[0].id,
      fingerprints: materialTaskEvidenceFingerprints(tasks[0], corpusSha256),
      campaign: {
        kind: CAMPAIGN_TASK_STATE_KIND,
        selected: true,
        setup_failed: false,
        preflight_failed: false,
        provider_attempted: true,
        executed: true,
        evaluator_ran: true,
        accepted: true,
        retryable: false,
        deferred: false,
        provider: { backend: "codex", mock: false },
        raw_pty: {
          path: "finished-in-private.raw",
          sizeBytes: Buffer.byteLength(rawBytes),
          sha256: sha256Hex(rawBytes),
        },
      },
      verdict: { submitEchoed: true },
      diag: { providerError: false },
      summary: { taskOk: true, reason: "pass" },
    };
    writeFileSync(
      resolve(ledgerDir, "result.json"),
      `${JSON.stringify({ status: "completed", results: [durable] }, null, 2)}\n`,
    );

    const run = spawnSync(process.execPath, [
      selectBatch,
      "3",
      "2",
      corpus,
      "--spec",
      "--skip-attempted",
      runs,
    ], { encoding: "utf8" });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    const ids = JSON.parse(run.stdout).map((task) => task.id);
    assert.ok(
      !ids.includes("finished-in-private"),
      "a durable attempt recorded in .private must not be offered again on resume",
    );
    assert.deepEqual(ids, ["still-outstanding"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a .private ledger row still has to earn exclusion — an unaccepted attempt is re-offered", () => {
  // The traversal fix must not become a blanket amnesty: descending into .private only
  // makes these rows visible, it does not lower the durable-attempt bar. An attempt that
  // set up but never got accepted is unfinished work and must come back.
  const root = mkdtempSync(join(tmpdir(), "omega-select-private-unaccepted-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const runs = resolve(root, "runs");
    const ledgerDir = resolve(runs, ".private");
    mkdirSync(ledgerDir, { recursive: true });

    const task = { id: "not-accepted", family: "fixture", category: "research", prompt: "Public prompt." };
    const corpusBytes = `${JSON.stringify([task], null, 2)}\n`;
    const corpusSha256 = sha256Hex(corpusBytes);
    writeFileSync(corpus, corpusBytes);

    const rawBytes = "raw PTY evidence for not-accepted\n";
    writeFileSync(resolve(runs, "not-accepted.raw"), rawBytes);

    writeFileSync(resolve(ledgerDir, "result.json"), `${JSON.stringify({
      status: "completed",
      results: [{
        id: task.id,
        fingerprints: materialTaskEvidenceFingerprints(task, corpusSha256),
        campaign: {
          kind: CAMPAIGN_TASK_STATE_KIND,
          selected: true,
          setup_failed: false,
          preflight_failed: false,
          provider_attempted: true,
          executed: true,
          evaluator_ran: true,
          accepted: false,
          retryable: true,
          deferred: false,
          provider: { backend: "codex", mock: false },
          raw_pty: {
            path: "not-accepted.raw",
            sizeBytes: Buffer.byteLength(rawBytes),
            sha256: sha256Hex(rawBytes),
          },
        },
        verdict: { submitEchoed: true },
        diag: { providerError: false },
        summary: { taskOk: false, reason: "task-failed" },
      }],
    }, null, 2)}\n`);

    const run = spawnSync(process.execPath, [
      selectBatch,
      "3",
      "1",
      corpus,
      "--spec",
      "--skip-attempted",
      runs,
    ], { encoding: "utf8" });

    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.deepEqual(
      JSON.parse(run.stdout).map((entry) => entry.id),
      ["not-accepted"],
      "an unaccepted, retryable attempt is unfinished work and must be re-offered",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("selected specs bind the exact corpus bytes without exposing evaluator answers in listings", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-material-identity-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const task = {
      id: "identity-task",
      family: "fixture",
      category: "research",
      prompt: "Report the public observation.",
      evaluator: { exactAnswer: "EVALUATOR_ONLY_ANSWER" },
      oracle: { expected: "EVALUATOR_ONLY_ORACLE" },
      gold: "EVALUATOR_ONLY_GOLD",
    };
    const corpusBytes = `${JSON.stringify([task], null, 2)}\n`;
    writeFileSync(corpus, corpusBytes);

    const specRun = spawnSync(process.execPath, [selectBatch, "1", "1", corpus, "--spec"], {
      encoding: "utf8",
    });
    assert.equal(specRun.status, 0, specRun.stderr || specRun.stdout);
    const [selected] = JSON.parse(specRun.stdout);
    assert.deepEqual(selected.fingerprints, {
      materialFingerprintAlgorithm: MATERIAL_TASK_FINGERPRINT_ALGORITHM,
      materialTaskSha256: materialTaskFingerprint(task),
      sourceCorpusSha256: sha256Hex(corpusBytes),
    });
    assert.equal(verifyMaterialTaskEvidenceBinding(selected).status, "verified");
    assert.equal(selected.prompt, task.prompt);
    assert.equal(selected.turns, undefined);
    assert.equal(selected.evaluator.exactAnswer, "EVALUATOR_ONLY_ANSWER");

    const listingRun = spawnSync(process.execPath, [selectBatch, "1", "1", corpus], {
      encoding: "utf8",
    });
    assert.equal(listingRun.status, 0, listingRun.stderr || listingRun.stdout);
    assert.equal(listingRun.stdout.includes("EVALUATOR_ONLY_ANSWER"), false);
    assert.equal(listingRun.stdout.includes("EVALUATOR_ONLY_ORACLE"), false);
    assert.equal(listingRun.stdout.includes("EVALUATOR_ONLY_GOLD"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("default selection is mixed-family, deterministic per seed, and family-narrowable", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-mixed-family-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const families = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const categories = ["research", "browser", "coding", "tool-call"];
    const tasks = [];
    for (const [f, family] of families.entries()) {
      for (let index = 0; index < 40; index++) {
        tasks.push({
          id: `${family}-${index}`,
          family,
          category: categories[(f + index) % categories.length],
          turns: [`${family} task ${index}`],
        });
      }
    }
    writeFileSync(corpus, `${JSON.stringify(tasks, null, 2)}\n`);

    const familiesOf = (stdout) =>
      stdout.trim().split("\n").filter(Boolean).map((line) => line.split("\t")[2]);
    const runSelect = (seed) =>
      spawnSync(process.execPath, [selectBatch, String(seed), "15", corpus], { encoding: "utf8" });

    const a = runSelect(7);
    const b = runSelect(7);
    const c = runSelect(99);
    assert.equal(a.status, 0, a.stderr || a.stdout);
    assert.equal(c.status, 0, c.stderr || c.stdout);

    // Same seed -> byte-identical selection.
    assert.equal(a.stdout, b.stdout, "same (corpus, seed) must be byte-identical");

    // A batch of 15 spans multiple families (mixed-family default, not one family).
    const famA = new Set(familiesOf(a.stdout));
    assert.ok(famA.size >= 4, `expected a multi-family batch, got ${[...famA].join(",")}`);

    // Different seed -> a different selection (still mixed).
    assert.notEqual(a.stdout, c.stdout, "a different seed must change the selection");
    assert.ok(new Set(familiesOf(c.stdout)).size >= 4);

    // --family escape hatch narrows to a single family for targeted reruns.
    const narrowed = spawnSync(
      process.execPath,
      [selectBatch, "7", "6", corpus, "--family", "gamma"],
      { encoding: "utf8" },
    );
    assert.equal(narrowed.status, 0, narrowed.stderr || narrowed.stdout);
    assert.deepEqual([...new Set(familiesOf(narrowed.stdout))], ["gamma"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B2-turn-survival · D5 — the wall-clock ladder is keyed on declared WORK SHAPE,
// not on one `longRunning` boolean.
//
// Real cost of the flat 230 000 ms, corpus-10k campaign: `swebench-django-16657`
// produced a patch the OFFICIAL SWE-bench hidden tests PASSED and was recorded
// `timeout`; nineteen attempts in total ended on the clock.
test("the wall-clock ladder budgets a provisioned repository above a web search", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-budget-"));
  try {
    const corpus = resolve(root, "corpus.json");
    // Every task is `longRunning` — the boolean the flat ladder collapsed to 230 000 ms.
    writeFileSync(corpus, `${JSON.stringify([
      {
        id: "repo-fix-1",
        family: "alpha-repo",
        category: "coding",
        longRunning: true,
        turns: ["Fix the issue."],
        // A declared execution environment that must be materialised before any task work.
        swebench: { instanceId: "alpha__alpha-1", repo: "alpha/alpha", baseCommit: "deadbeef" },
      },
      {
        id: "web-search-1",
        family: "beta-research",
        category: "research",
        longRunning: true,
        turns: ["Who won?"],
      },
      {
        id: "dialogue-1",
        family: "gamma-tools",
        category: "tool-call",
        longRunning: true,
        turns: ["Book it."],
      },
      {
        id: "explicit-1",
        family: "delta",
        category: "coding",
        longRunning: true,
        timeout: 1_800_000,
        turns: ["Long one."],
      },
    ])}\n`);

    const run = spawnSync(process.execPath, [selectBatch, "4", "9", corpus, "--spec"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const budgets = new Map(JSON.parse(run.stdout).map((task) => [task.id, task.timeout]));

    // A task that must clone and check out a repository gets the category budget PLUS the
    // environment-provisioning budget — it is not a web search.
    assert.equal(budgets.get("repo-fix-1"), 540_000);
    assert.equal(budgets.get("web-search-1"), 300_000);
    // `longRunning` is now a FLOOR, never a cap: a short category keeps the historical 230 000 ms
    // rather than dropping to its 150 000 ms base, so no task loses clock.
    assert.equal(budgets.get("dialogue-1"), 230_000);
    // An explicit per-task budget still wins outright.
    assert.equal(budgets.get("explicit-1"), 1_800_000);

    // The provisioned repository must outrank the flat value it replaced.
    assert.ok(budgets.get("repo-fix-1") > budgets.get("web-search-1"));
    for (const id of ["repo-fix-1", "web-search-1", "dialogue-1", "explicit-1"]) {
      assert.ok(budgets.get(id) >= 230_000, `${id} must never lose clock`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a task with no declared environment and no longRunning keeps a modest budget", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-budget-short-"));
  try {
    const corpus = resolve(root, "corpus.json");
    writeFileSync(corpus, `${JSON.stringify([
      { id: "render-1", family: "eps", category: "render", turns: ["Draw."] },
      { id: "tool-1", family: "zeta", category: "tool-call", turns: ["Call."] },
      { id: "unknown-1", family: "eta", category: "mystery", turns: ["Do."] },
      {
        id: "image-1",
        family: "theta",
        category: "terminal",
        turns: ["Run."],
        evaluator: { kind: "container-tests/v1", dockerImage: "ghcr.io/example/task:1" },
      },
    ])}\n`);
    const run = spawnSync(process.execPath, [selectBatch, "4", "11", corpus, "--spec"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const budgets = new Map(JSON.parse(run.stdout).map((task) => [task.id, task.timeout]));
    assert.equal(budgets.get("render-1"), 90_000);
    assert.equal(budgets.get("tool-1"), 150_000);
    assert.equal(budgets.get("unknown-1"), 180_000);
    // A declared container image is an execution environment to materialise, exactly like a repo.
    assert.equal(budgets.get("image-1"), 900_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The spec projection must carry every material digest the DRIVER requires.
 *
 * `compactTerminalBenchMeta` copies an explicit allow-list of `terminalBench` fields into the spec.
 * The corpus builder later added `materialSnapshotSha256` and `testsSnapshotSha256` — a
 * tamper-evidence guarantee — and `terminal-bench-environment.mjs` began REQUIRING them via
 * `requiredSha256`. The allow-list was never told, so a spec built from a perfectly valid corpus
 * arrived at the driver with the fields stripped and every terminal-bench task was refused as
 * `terminal-bench-environment-unavailable`. Measured 2026-08-21: corpus 88/88 valid, spec 0/5.
 *
 * The failure reads as a broken machine and is really a field that fell out in transit, which is why
 * it survived a corpus repair: the corpus was already right.
 */
test("terminal-bench specs keep every material digest the driver requires", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-select-tb-digest-"));
  try {
    const corpus = resolve(root, "corpus.json");
    const digest = (seed) => seed.repeat(64).slice(0, 64);
    writeFileSync(corpus, `${JSON.stringify([{
      id: "terminal-bench-2-1-probe",
      family: "terminal-bench",
      category: "terminal",
      runtime: "terminal-bench",
      turns: ["do the thing"],
      evaluator: {
        kind: "terminal-bench-tests/v1",
        dockerImage: "example@sha256:" + digest("a"),
        contentSha256: digest("b"),
        materialSnapshotSha256: digest("c"),
        testsSnapshotSha256: digest("d"),
        verifierTimeoutSec: 60,
      },
      terminalBench: {
        taskName: "probe",
        dataset: "terminal-bench",
        version: "2.1",
        dockerImage: "example@sha256:" + digest("a"),
        contentSha256: digest("b"),
        materialSnapshotSha256: digest("c"),
        testsSnapshotSha256: digest("d"),
        verifierTimeoutSec: 60,
        agentTimeoutSec: 600,
      },
    }], null, 2)}\n`);

    const run = spawnSync(process.execPath, [selectBatch, "1", "1", corpus, "--spec"], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const [spec] = JSON.parse(run.stdout);

    // A lowercase sha256 on BOTH sides — the driver reads `task.terminalBench`, and the corpus
    // record also carries the pair under `evaluator`. Losing either is a silent refusal at run time.
    for (const container of ["terminalBench", "evaluator"]) {
      for (const field of ["contentSha256", "materialSnapshotSha256", "testsSnapshotSha256"]) {
        assert.match(
          String(spec?.[container]?.[field] ?? ""),
          /^[0-9a-f]{64}$/u,
          `${container}.${field} must survive the spec projection`
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
