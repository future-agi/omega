/**
 * The docs evidence chain (docs spec A4.6 item 10, A4-CR3.8): the runners' `--results` files,
 * collect.mjs merging them into docs-evidence.json, and stamp.mjs turning that into what a
 * "Tested" chip says. Known positives first: a failing test must come out failed at every step.
 *
 *     node --test scripts/docs/evidence/evidence.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runnerFor } from "../../../docs/public-docs/site/highlight/_frame.mjs";
import { collectEvidence, expandGlob, main as collectMain, parsePassedStep, resultsProblems } from "./collect.mjs";
import { chipLabel, createStamp, EVIDENCE_SCHEMA, loadEvidence, resolveEvidence, resultFor } from "./stamp.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const scratch = mkdtempSync(path.join(tmpdir(), "omega-docs-evidence-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function tree(name, files) {
  const root = path.join(scratch, name);
  for (const [relative, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    writeFileSync(path.join(root, relative), content);
  }
  return root;
}

/** Spawn a runner the way CI does, outside this test's own node --test context. */
function run(argv, cwd = REPO) {
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, argv, { cwd, env, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const PASS = 'import { test } from "node:test";\ntest("ok", () => {});\n';
const FAIL = 'import { test } from "node:test";\ntest("broken on purpose", () => { throw new Error("recipe broke"); });\n';

/** A copy of examples/cookbook/run-all.mjs in a fixture repo, with one cookbook of each outcome. */
function cookbookFixture() {
  const root = tree("cookbook", {
    "examples/cookbook/_shared/harness.test.mjs": PASS,
    "examples/cookbook/01-ok/index.test.mjs": PASS,
    "examples/cookbook/02-bad/index.test.mjs": FAIL,
    "examples/cookbook/03-empty/index.test.mjs": "// asserts nothing\n",
    "examples/cookbook/04-missing/index.mjs": "export {};\n",
    "examples/cookbook/Bad_Name/index.test.mjs": PASS
  });
  copyFileSync(path.join(REPO, "examples/cookbook/run-all.mjs"), path.join(root, "examples/cookbook/run-all.mjs"));
  // run-all.mjs imports _shared/live-gate.mjs (the --live output check), so it cannot load without it.
  copyFileSync(path.join(REPO, "examples/cookbook/_shared/live-gate.mjs"), path.join(root, "examples/cookbook/_shared/live-gate.mjs"));
  // run-all.mjs starts every recipe with the sign-in guard (--import scripts/lib/no-sign-in-preload.mjs),
  // so the fixture repo needs the guard too, or every recipe fails before it runs. Copy every guard
  // module (preload, guard and the modules the guard imports, e.g. no-sign-in-classify.mjs), not a
  // fixed list: a list goes stale the day the guard is split again, and every recipe then fails.
  mkdirSync(path.join(root, "scripts/lib"), { recursive: true });
  const guardModules = readdirSync(path.join(REPO, "scripts/lib")).filter((file) => /^no-sign-in-.*\.mjs$/.test(file) && !file.endsWith(".test.mjs"));
  assert.ok(guardModules.includes("no-sign-in-preload.mjs") && guardModules.includes("no-sign-in-guard.mjs"), guardModules.join(", "));
  for (const file of guardModules) copyFileSync(path.join(REPO, "scripts/lib", file), path.join(root, "scripts/lib", file));
  return root;
}

test("run-all.mjs --results records every outcome, and writes before the failing exit", () => {
  const root = cookbookFixture();
  const results = path.join(root, "out/nested/cookbooks.json");
  const r = run([path.join(root, "examples/cookbook/run-all.mjs"), "--results", results], root);
  assert.equal(r.code, 1, r.out);
  const byFile = Object.fromEntries(readJson(results).map((entry) => [entry.file, entry]));
  assert.deepEqual(Object.keys(byFile).sort(), [
    "examples/cookbook/01-ok/index.test.mjs",
    "examples/cookbook/02-bad/index.test.mjs",
    "examples/cookbook/03-empty/index.test.mjs",
    "examples/cookbook/04-missing/index.test.mjs",
    "examples/cookbook/Bad_Name",
    "examples/cookbook/_shared/harness.test.mjs",
    "examples/cookbook/run-all.mjs"
  ]);
  for (const entry of Object.values(byFile)) {
    assert.equal(entry.runner, "docs:cookbooks");
    assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs >= 0, JSON.stringify(entry));
  }
  assert.equal(byFile["examples/cookbook/01-ok/index.test.mjs"].pass, true);
  assert.equal(byFile["examples/cookbook/01-ok/index.test.mjs"].reason, undefined);
  assert.equal(byFile["examples/cookbook/02-bad/index.test.mjs"].pass, false);
  assert.match(byFile["examples/cookbook/02-bad/index.test.mjs"].reason, /broken on purpose.*Error: recipe broke/);
  assert.deepEqual([byFile["examples/cookbook/03-empty/index.test.mjs"].pass, byFile["examples/cookbook/03-empty/index.test.mjs"].reason], [false, "the test file defines no tests"]);
  assert.match(byFile["examples/cookbook/04-missing/index.test.mjs"].reason, /04-missing has no index\.test\.mjs/);
  assert.match(byFile["examples/cookbook/Bad_Name"].reason, /is not named <nn>-<slug>/);
  assert.equal(byFile["examples/cookbook/run-all.mjs"].pass, false, "the runner's own entry fails with the gate");

  const only = path.join(root, "out/only.json");
  assert.equal(run([path.join(root, "examples/cookbook/run-all.mjs"), "--only", "01-ok", "--results", only], root).code, 0);
  assert.deepEqual(readJson(only).map((entry) => [entry.file, entry.pass]), [["examples/cookbook/01-ok/index.test.mjs", true]], "a partial run records no runner entry");

  const none = path.join(root, "out/none.json");
  assert.equal(run([path.join(root, "examples/cookbook/run-all.mjs"), "--only", "99-nope", "--results", none], root).code, 2);
  assert.deepEqual(readJson(none), [], "an empty run still writes its (empty) results");
  assert.equal(run([path.join(root, "examples/cookbook/run-all.mjs"), "--results"], root).code, 2, "--results needs a value");
});

test("run-snippets.mjs --results records tests and problems, and refuses modes that run nothing", () => {
  const hello = 'export async function main() { return "hi"; }\n';
  const dir = tree("snippets", {
    "ok/hello.ts": hello,
    "ok/hello.test.ts": 'import { test } from "node:test";\nimport { main } from "./hello.ts";\ntest("hello", async () => { if ((await main()) !== "hi") throw new Error("wrong"); });\n',
    "bad/hello.ts": hello,
    "bad/hello.test.ts": 'import { test } from "node:test";\nimport { main } from "./hello.ts";\ntest("hello", async () => { if ((await main()) !== "bye") throw new Error("wrong greeting"); });\n',
    "untested/alone.ts": "export async function main() { return 1; }\n"
  });
  const results = path.join(scratch, "snippet-results/run.json");
  const r = run(["scripts/docs/run-snippets.mjs", "--dir", dir, "--results", results]);
  assert.equal(r.code, 1, r.out);
  const entries = readJson(results);
  const at = (suffix) => entries.find((entry) => entry.file.endsWith(suffix));
  assert.equal(entries.length, 3, JSON.stringify(entries, null, 2));
  assert.equal(at("/ok/hello.test.ts").pass, true);
  assert.equal(at("/bad/hello.test.ts").pass, false);
  assert.match(at("/bad/hello.test.ts").reason, /✖ hello.*Error: wrong greeting/);
  assert.equal(at("/untested/alone.ts").pass, false);
  assert.match(at("/untested/alone.ts").reason, /is not imported by any test/);
  assert.ok(entries.every((entry) => entry.runner === "docs:snippets" && path.isAbsolute(entry.file)), "a --dir outside the repository is recorded by absolute path");

  assert.equal(run(["scripts/docs/run-snippets.mjs", "--list", "--results", results]).code, 2);
  assert.equal(run(["scripts/docs/run-snippets.mjs", "--typecheck", "--results", results]).code, 2);
});

test("run-snippets.mjs records repo-relative test paths, the ones a Tested chip names", () => {
  const results = path.join(scratch, "snippet-results/real.json");
  const r = run(["scripts/docs/run-snippets.mjs", "--only", "_shared/models.test.ts", "--results", results]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(readJson(results).map((entry) => [entry.file, entry.pass]), [["examples/docs/_shared/models.test.ts", true]]);
  // The chip's lookup key comes from the builder's own rule; both sides must agree on the shape.
  assert.equal(runnerFor("examples/docs/how-to/retry.ts"), "examples/docs/how-to/retry.test.ts");
  assert.equal(runnerFor("examples/cookbook/02-bad/index.mjs"), "examples/cookbook/02-bad/index.test.mjs");
});

test("collect merges results, fails a conflict, and rejects paths outside the repository", () => {
  const evidence = collectEvidence({
    results: [
      { source: "a", entries: [{ file: "x/one.test.ts", runner: "docs:snippets", pass: true, durationMs: 5 }, { file: "x/two.test.ts", runner: "docs:snippets", pass: true, durationMs: 1 }] },
      { source: "b", entries: [{ file: "x/two.test.ts", runner: "docs:snippets", pass: false, durationMs: 2, reason: "flaked" }] }
    ],
    passedSteps: [{ runner: "check:guide-examples", files: ["docs/developer-guide/examples/run-all.mjs"] }],
    sha: "0123456789abcdef0123456789abcdef01234567",
    createdAt: "2026-09-24T00:00:00.000Z"
  });
  assert.equal(evidence.schema, EVIDENCE_SCHEMA);
  assert.deepEqual(evidence.results.map((entry) => entry.file), ["docs/developer-guide/examples/run-all.mjs", "x/one.test.ts", "x/two.test.ts"], "one entry per file, sorted");
  assert.equal(resultFor(evidence, "x/one.test.ts").pass, true);
  assert.equal(resultFor(evidence, "x/two.test.ts").pass, false);
  assert.match(resultFor(evidence, "x/two.test.ts").reason, /conflicting results/);
  assert.equal(resultFor(evidence, "docs/developer-guide/examples/run-all.mjs").runner, "check:guide-examples");
  assert.deepEqual(evidence.runners["docs:snippets"], { entries: 2, passed: 1, failed: 1 });

  assert.deepEqual(resultsProblems([{ file: "a.test.ts", runner: "r", pass: true, durationMs: 0 }]), []);
  assert.equal(resultsProblems({}).length, 1);
  for (const file of ["/abs/a.test.ts", "../up/a.test.ts", "C:/win/a.ts"]) {
    assert.match(resultsProblems([{ file, runner: "r", pass: true, durationMs: 0 }]).join(), /not a repo-relative path/, file);
  }
  assert.match(resultsProblems([{ file: "a", runner: "r", pass: "yes", durationMs: -1 }]).join(), /pass must be true or false.*durationMs/);
});

test("--passed-step expands globs inside one segment, and a glob that matches nothing fails", () => {
  const root = tree("glob", { "g/examples/01-a.mjs": "", "g/examples/02-b.mjs": "", "g/examples/run-all.mjs": "", "g/examples/sub/03-c.mjs": "" });
  assert.deepEqual(expandGlob(root, "g/examples/0*.mjs"), ["g/examples/01-a.mjs", "g/examples/02-b.mjs"]);
  assert.deepEqual(parsePassedStep("check:guide-examples=g/examples/run-all.mjs,g/examples/0*.mjs", root), {
    runner: "check:guide-examples",
    files: ["g/examples/01-a.mjs", "g/examples/02-b.mjs", "g/examples/run-all.mjs"]
  });
  assert.throws(() => parsePassedStep("check:guide-examples=g/nothing/*.mjs", root), /matches no file/);
  assert.throws(() => parsePassedStep("no-equals-sign", root), /<runner>=<glob>/);
  assert.throws(() => expandGlob(root, "../outside/*.mjs"), /not a repo-relative path/);
});

test("the collect CLI writes docs-evidence.json, and fails loudly on a missing or malformed results file", () => {
  const dir = path.join(scratch, "cli");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "good.json"), JSON.stringify([{ file: "examples/cookbook/01-ok/index.test.mjs", runner: "docs:cookbooks", pass: true, durationMs: 3 }, { file: "examples/cookbook/02-bad/index.test.mjs", runner: "docs:cookbooks", pass: false, durationMs: 4 }]));
  writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ not: "an array" }));
  // Output goes to sinks: stubbing process.stdout would swallow node --test's own reports.
  const sink = { write: () => true };
  const quiet = { env: {}, cwd: dir, stdout: sink, stderr: sink };
  const sha = "fedcba9876543210fedcba9876543210fedcba98";
  assert.equal(collectMain(["--results", "good.json", "--sha", sha, "--out", "out/evidence.json"], quiet), 0);
  const evidence = loadEvidence(path.join(dir, "out/evidence.json"));
  assert.equal(evidence.sha, sha);
  assert.equal(evidence.ci, false, "no CI environment: the chips will say 'locally'");
  assert.equal(resultFor(evidence, "examples/cookbook/02-bad/index.test.mjs").pass, false);
  assert.equal(collectMain(["--results", "good.json", "--sha", sha, "--out", "out/e2.json", "--check"], quiet), 1, "--check fails on a failed result");
  assert.equal(collectMain(["--results", "missing.json", "--sha", sha, "--out", "out/e3.json"], quiet), 2);
  assert.equal(collectMain(["--results", "bad.json", "--sha", sha, "--out", "out/e4.json"], quiet), 2);
  assert.equal(collectMain(["--results", "good.json"], quiet), 2, "--out is required");
  assert.equal(collectMain(["--results", "good.json", "--sha", sha, "--out", "out/ci.json"], { ...quiet, env: { GITHUB_ACTIONS: "true", GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "7" } }), 0);
  const inCi = loadEvidence(path.join(dir, "out/ci.json"));
  assert.deepEqual([inCi.ci, inCi.runUrl], [true, "https://github.com/o/r/actions/runs/7"]);
  assert.throws(() => loadEvidence(path.join(dir, "bad.json")), /bad\.json: schema is undefined/);
  assert.throws(() => loadEvidence(path.join(dir, "nope.json")), /nope\.json: does not exist/);
});

const SHA = "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d";
const EVIDENCE = {
  schema: EVIDENCE_SCHEMA,
  sha: SHA,
  dirty: false,
  ci: true,
  createdAt: "2026-09-24T00:00:00.000Z",
  runUrl: null,
  runners: {},
  results: [
    { file: "examples/cookbook/01-ok/index.test.mjs", runner: "docs:cookbooks", pass: true, durationMs: 10 },
    { file: "examples/docs/how-to/retry.test.ts", runner: "docs:snippets", pass: false, durationMs: 12, reason: "expected 3 attempts, got 1" }
  ]
};

test("a chip says passed, failed or not run, from the evidence and nothing else", () => {
  assert.deepEqual(chipLabel("examples/cookbook/01-ok/index.test.mjs", EVIDENCE), {
    state: "passed",
    text: "Passed in CI · docs:cookbooks · 1a2b3c4",
    title: `examples/cookbook/01-ok/index.test.mjs passed in CI (docs:cookbooks) at ${SHA}`
  });
  const failed = chipLabel("examples/docs/how-to/retry.test.ts", EVIDENCE);
  assert.equal(failed.state, "failed");
  assert.equal(failed.text, "Failed in CI · docs:snippets · 1a2b3c4");
  assert.match(failed.title, /failed in CI \(docs:snippets\) at 1a2b.*: expected 3 attempts, got 1$/);
  assert.deepEqual([chipLabel("examples/docs/other/x.test.ts", EVIDENCE).state, chipLabel("examples/docs/other/x.test.ts", EVIDENCE).text], ["not-run", "Not run in this build"]);
  assert.deepEqual([chipLabel("examples/cookbook/01-ok/index.test.mjs", null).state, chipLabel("examples/cookbook/01-ok/index.test.mjs", null).text], ["not-run", "Not run in this build"]);
  const local = chipLabel("examples/cookbook/01-ok/index.test.mjs", { ...EVIDENCE, ci: false, dirty: true });
  assert.equal(local.text, "Passed locally · docs:cookbooks · 1a2b3c4");
  assert.match(local.title, /with uncommitted changes/);
});

test("a fixture run end to end: a failing recipe test flips its chip and fails --release", () => {
  const root = cookbookFixture();
  const results = path.join(root, "out/cookbooks.json");
  assert.equal(run([path.join(root, "examples/cookbook/run-all.mjs"), "--results", results], root).code, 1);
  const evidence = collectEvidence({ results: [{ source: results, entries: readJson(results) }], sha: SHA, ci: true });

  // The path each page's chip asks for is the builder's runnerFor() of the included recipe file.
  const stamp = createStamp(evidence);
  const good = stamp.chip(runnerFor("examples/cookbook/01-ok/index.mjs"));
  const bad = stamp.chip(runnerFor("examples/cookbook/02-bad/index.mjs"));
  assert.deepEqual([good.state, good.text], ["passed", "Passed in CI · docs:cookbooks · 1a2b3c4"]);
  assert.deepEqual([bad.state, bad.text], ["failed", "Failed in CI · docs:cookbooks · 1a2b3c4"]);
  assert.deepEqual(stamp.summary(), { sha: SHA, ci: true, chips: 2, passed: 1, failed: 1, "not-run": 0 });
  const problems = stamp.releaseProblems({ headSha: SHA });
  assert.deepEqual(problems.map((problem) => problem.path), ["examples/cookbook/02-bad/index.test.mjs"]);
  assert.match(problems[0].why, /failed in the stamped run/);

  // Once the recipe is fixed, the same chips pass and the release has nothing to say.
  writeFileSync(path.join(root, "examples/cookbook/02-bad/index.test.mjs"), PASS);
  const fixed = collectEvidence({ results: [{ source: "fixed", entries: readJson(results).map((entry) => ({ ...entry, pass: true, reason: undefined })) }], sha: SHA, ci: true });
  const clean = createStamp(fixed);
  clean.chip("examples/cookbook/01-ok/index.test.mjs");
  clean.chip("examples/cookbook/02-bad/index.test.mjs");
  assert.deepEqual(clean.releaseProblems({ headSha: SHA }), []);
});

test("--release refuses evidence that is missing, stale, local or dirty", () => {
  const chipped = (evidence, paths = ["examples/cookbook/01-ok/index.test.mjs"]) => {
    const stamp = createStamp(evidence);
    for (const file of paths) stamp.chip(file);
    return stamp;
  };
  assert.deepEqual(createStamp(null).releaseProblems(), [], "a site with no chips needs no evidence");
  assert.match(chipped(null).releaseProblems()[0].why, /1 Tested chip\(s\) and no test results: build a release with --evidence/);
  assert.match(chipped(EVIDENCE).releaseProblems({ headSha: "f".repeat(40) })[0].why, /the evidence is for 1a2b.*, the build is ffff/);
  assert.match(chipped({ ...EVIDENCE, ci: false }).releaseProblems()[0].why, /not recorded in CI/);
  assert.match(chipped({ ...EVIDENCE, dirty: true }).releaseProblems()[0].why, /uncommitted changes/);
  assert.deepEqual(chipped(EVIDENCE, ["examples/docs/none/x.test.ts"]).releaseProblems().map((problem) => problem.why), ["has no result in the stamped run"]);
  assert.deepEqual(chipped(EVIDENCE).releaseProblems({ headSha: SHA }), []);
});

test("the evidence file reads as a runner results file too, and a bad --evidence value fails the build", () => {
  // A reader of runner results ([{ file, runner, pass }] or { results }) finds each entry by file.
  assert.ok(Array.isArray(EVIDENCE.results) && EVIDENCE.results.every((entry) => typeof entry.file === "string" && typeof entry.pass === "boolean"));
  assert.equal(resolveEvidence(null), null);
  assert.equal(resolveEvidence(""), null);
  assert.equal(resolveEvidence(EVIDENCE), EVIDENCE);
  assert.throws(() => resolveEvidence({ ...EVIDENCE, results: {} }), /results must be an array/);
  assert.throws(() => resolveEvidence({ ...EVIDENCE, results: [EVIDENCE.results[0], EVIDENCE.results[0]] }), /listed twice/);
  assert.throws(() => resolveEvidence(path.join(scratch, "missing-evidence.json")), /does not exist/);
});
