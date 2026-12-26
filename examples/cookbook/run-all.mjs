/**
 * Run every cookbook and fail if any of them stops working.
 *
 * A cookbook is a folder `examples/cookbook/<nn-slug>/` with a runnable recipe (`index.mjs`) and a
 * keyless test (`index.test.mjs`) that asserts what the recipe does, not only that it exits 0. The
 * default mode runs each test with `node --test` and no model key; it also runs the harness's own
 * tests in `_shared/`. `--live` instead runs each recipe against a real model: the one named by
 * `OMEGA_LIVE_MODEL` (`<vendor>:<model>`, with that vendor's key set), else Gemini on Vertex AI.
 *
 *     node examples/cookbook/run-all.mjs                         # keyless gate (exit 1 on any failure)
 *     node examples/cookbook/run-all.mjs --only 02-tool-calling-agent
 *     node examples/cookbook/run-all.mjs --verbose               # show each child's output
 *     node examples/cookbook/run-all.mjs --results results.json  # also write one result per test file
 *     OMEGA_VERTEX_CREDS=/path/to/key OMEGA_LIVE_SPEND_LOG=live-spend.jsonl node examples/cookbook/run-all.mjs --live
 *     OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-6-luna OMEGA_LIVE_SPEND_LOG=live-spend.jsonl node examples/cookbook/run-all.mjs --live
 *
 * Each child runs with cwd = the repo root, so `@omega/core` resolves the way it does for a reader,
 * and is killed after 240 s.
 *
 * Nothing is skipped silently. A folder here that is not `_shared` and not named `<nn>-<slug>`, a
 * cookbook without the file the mode runs, and (keyless) a test file that ran no test all FAIL.
 *
 * `--results <file>` writes `[{ file, runner, pass, durationMs, reason? }]`: one entry per file the
 * run tried (repo-relative, the test path a page's "Tested" chip names), one per FAIL line above,
 * and, on a full keyless run, one for this runner itself. It is written before the exit, on a
 * failing run too. scripts/docs/evidence/collect.mjs merges these files into docs-evidence.json.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../..");
const TIMEOUT_MS = 240_000;

const args = process.argv.slice(2);
const live = args.includes("--live");
const verbose = args.includes("--verbose");
const onlyAt = args.indexOf("--only");
const only = onlyAt === -1 ? undefined : args[onlyAt + 1];
if (onlyAt !== -1 && (only === undefined || only.startsWith("--"))) {
  process.stderr.write("--only needs a cookbook folder name, e.g. --only 01-first-agent\n");
  process.exit(2);
}
const resultsAt = args.indexOf("--results");
const resultsFile = resultsAt === -1 ? undefined : args[resultsAt + 1];
if (resultsAt !== -1 && (resultsFile === undefined || resultsFile.startsWith("--"))) {
  process.stderr.write("--results needs a file path, e.g. --results cookbook-results.json\n");
  process.exit(2);
}

const liveModel = live ? process.env.OMEGA_LIVE_MODEL?.trim() || undefined : undefined;
if (live && !liveModel && !process.env.OMEGA_VERTEX_CREDS) {
  process.stderr.write("--live calls a real model: set OMEGA_LIVE_MODEL=<vendor>:<model> (with that vendor's key), or OMEGA_VERTEX_CREDS to the path of a service-account key file for Vertex AI.\n");
  process.exit(2);
}
if (live && !process.env.OMEGA_LIVE_SPEND_LOG) {
  // Every live call of a gate run is accounted for; a one-off `OMEGA_LIVE_VERTEX=1 node <recipe>` may skip the log.
  process.stderr.write("--live must log every call: set OMEGA_LIVE_SPEND_LOG to a JSONL file (for example live-spend.jsonl).\n");
  process.exit(2);
}

const entryFile = live ? "index.mjs" : "index.test.mjs";
const COOKBOOK_NAME = /^\d{2}-[a-z0-9-]+$/;
const folders = readdirSync(HERE, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "_shared" && entry.name !== "node_modules")
  .map((entry) => entry.name)
  .sort();
const cookbooks = folders.filter((name) => COOKBOOK_NAME.test(name));

// A folder the gate would not run fails instead of vanishing: a misnamed cookbook folder, or a
// cookbook without the file this mode runs (its test, or its recipe with --live).
const problems = [
  ...folders.filter((name) => !COOKBOOK_NAME.test(name)).map((name) => ({ name, why: "is not named <nn>-<slug> (two digits, lowercase slug), so the runner would never run it" })),
  ...cookbooks.filter((name) => !existsSync(join(HERE, name, entryFile))).map((name) => ({ name, why: `has no ${entryFile}` }))
].filter((problem) => only === undefined || problem.name === only);

// The harness tests run with the keyless gate (never live, never filtered away by a cookbook --only).
const jobs = cookbooks
  .filter((name) => only === undefined || name === only)
  .filter((name) => existsSync(join(HERE, name, entryFile)))
  .map((name) => ({ name, file: join(HERE, name, entryFile) }));
if (!live && only === undefined) {
  for (const file of readdirSync(join(HERE, "_shared")).filter((f) => f.endsWith(".test.mjs")).sort()) {
    jobs.unshift({ name: `_shared/${file}`, file: join(HERE, "_shared", file) });
  }
}

// --results: what this run tried, keyed by the repo path a page's "Tested" chip names.
const RUNNER = live ? "docs:cookbooks --live" : "docs:cookbooks";
const results = [];
const repoPath = (file) => relative(REPO, file).split("\\").join("/");
const record = (file, pass, durationMs, reason) => results.push({ file: repoPath(file), runner: RUNNER, pass, durationMs, ...(reason ? { reason } : {}) });
function writeResults() {
  if (resultsFile === undefined) return;
  const target = resolve(resultsFile);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(results, null, 2)}\n`);
}

if (jobs.length === 0 && problems.length === 0) {
  process.stderr.write(only !== undefined
    ? `No cookbook named "${only}". Known: ${cookbooks.join(", ") || "(none)"}\n`
    : `No cookbooks found under ${HERE}\n`);
  writeResults();
  process.exit(2);
}

// NODE_NO_WARNINGS: Node 22 prints ExperimentalWarning for node:sqlite on stderr (Node 26 does not);
// recipes and their tests should see the same output on every supported Node.
const childEnv = { ...process.env, NODE_NO_WARNINGS: "1" };
if (live && liveModel) {
  childEnv.OMEGA_LIVE_MODEL = liveModel; // the named model wins over Vertex AI
  delete childEnv.OMEGA_LIVE_VERTEX;
} else if (live) {
  childEnv.OMEGA_LIVE_VERTEX = "1";
  delete childEnv.OMEGA_LIVE_MODEL;
} else {
  delete childEnv.OMEGA_LIVE_VERTEX; // the keyless gate never spends
  delete childEnv.OMEGA_LIVE_MODEL; // keyless: tests ignore it anyway
}
// With FI_API_KEY and FI_SECRET_KEY set, every runtime a recipe builds traces to Future AGI, prompts
// included. A gate run never does: the developer's own keys stay out of the children's environment.
for (const name of ["FI_API_KEY", "FI_SECRET_KEY", "FI_BASE_URL", "FI_PROJECT_NAME", "OMEGA_FI_TRACING", "OMEGA_FI_CAPTURE_CONTENT"]) {
  delete childEnv[name];
}
// Every recipe runs with the sign-in guard: one that would open a browser, prompt for the macOS
// Keychain, or start the real codex/claude CLI fails (scripts/lib/no-sign-in-preload.mjs).
const SIGN_IN_GUARD = pathToFileURL(join(REPO, "scripts/lib/no-sign-in-preload.mjs")).href;
const run = (file) => new Promise((resolveRun) => {
  const argv = live ? ["--import", SIGN_IN_GUARD, file] : ["--import", SIGN_IN_GUARD, "--test", "--test-reporter=spec", file];
  const started = Date.now();
  const child = spawn(process.execPath, argv, { cwd: REPO, env: childEnv, timeout: TIMEOUT_MS, killSignal: "SIGKILL" });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("close", (code, signal) => resolveRun({ code, signal, out, err, ms: Date.now() - started }));
  child.on("error", (e) => resolveRun({ code: -1, signal: null, out, err: String(e), ms: Date.now() - started }));
});

process.stdout.write(`cookbooks (${live ? `live: ${liveModel ?? "Vertex AI"}` : "keyless"})\n`);
let failed = 0;
for (const problem of problems) {
  failed += 1;
  process.stdout.write(`FAIL  ${problem.name}  ${problem.why}\n`);
  // A cookbook without its test fails under the test's path, so the chip naming that test turns red.
  record(join(HERE, problem.name, COOKBOOK_NAME.test(problem.name) ? entryFile : ""), false, 0, `${problem.name} ${problem.why}`);
}
for (const job of jobs) {
  const r = await run(job.file);
  const counts = live ? null : testCounts(r.out);
  // Keyless, a test file that exits 0 must also show it ran something; an unreadable summary is loud, not a pass.
  const empty = live || r.code !== 0 ? null : counts === null ? "could not read node --test's summary (ℹ tests N)" : emptyRunReason(counts, r.out, job.file);
  const liveProblem = live && r.code === 0 ? liveOutputFailure(r.out, r.err) : null;
  const ok = r.code === 0 && empty === null && liveProblem === null;
  if (!ok) failed += 1;
  record(job.file, ok, r.ms, ok ? null : empty ?? liveProblem ?? failureReason(r));
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${job.name}  (${(r.ms / 1000).toFixed(1)} s)${empty ? `  ${empty}` : liveProblem ? `  ${liveProblem}` : ""}\n`);
  if (ok && counts && counts.skipped + counts.todo > 0) {
    process.stdout.write(`        note: ${counts.skipped} skipped and ${counts.todo} todo test(s) did not run\n`);
  }
  if (verbose || (!ok && empty === null)) {
    const shown = verbose ? `${r.out}${r.err}` : failureSummary(r);
    for (const line of shown.trimEnd().split("\n")) process.stdout.write(`        ${line}\n`);
  }
}

const total = jobs.length + problems.length;
process.stdout.write(`\ncookbooks: ${total} | pass ${total - failed} | fail ${failed}\n`);
// The runner's own entry stands for the whole gate (`verified-by: examples/cookbook/run-all.mjs`),
// so it is recorded only when the whole keyless gate ran.
if (!live && only === undefined) record(fileURLToPath(import.meta.url), failed === 0, results.reduce((sum, entry) => sum + entry.durationMs, 0));
writeResults();
process.exit(failed > 0 ? 1 : 0);

/** The counts from node --test's spec summary (`ℹ tests 3` …), or null when it printed none. */
function testCounts(out) {
  const read = (label) => {
    const match = new RegExp(`^ℹ ${label} (\\d+)$`, "m").exec(out);
    return match ? Number(match[1]) : null;
  };
  const counts = { tests: read("tests"), pass: read("pass"), skipped: read("skipped") ?? 0, todo: read("todo") ?? 0 };
  return counts.tests === null || counts.pass === null ? null : counts;
}

/**
 * Why a test file that exited 0 still proves nothing, or null. A cookbook test must assert something.
 * A file with no test() calls is reported by node --test as ONE passing test named after the file.
 */
function emptyRunReason(counts, out, file) {
  const fileOnly = counts.tests === 1 && out.split("\n").some((line) => line.startsWith(`✔ ${file} (`));
  if (counts.tests === 0 || fileOnly) return "the test file defines no tests";
  if (counts.pass === 0) return `none of its ${counts.tests} test(s) ran (all skipped or todo)`;
  return null;
}

/** A failure in one line for --results: the failing test and its error, from failureSummary. */
function failureReason(r) {
  const lines = failureSummary(r).split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("test at "));
  return lines.slice(0, 2).join(" | ").slice(0, 300);
}

function failureSummary(r) {
  if (r.signal === "SIGKILL" && r.ms >= TIMEOUT_MS) return `timed out after ${TIMEOUT_MS / 1000} s`;
  const text = `${r.out}\n${r.err}`;
  // node --test prints each failing test's name after the "failing tests:" marker.
  const failing = text.split("failing tests:")[1];
  if (failing !== undefined) return failing.trim().split("\n").slice(0, 12).join("\n");
  const first = /(\w*Error[^\n]*)/.exec(text);
  return first ? first[1] : text.trim().split("\n").slice(-3).join(" | ");
}

import { liveOutputFailure } from "./_shared/live-gate.mjs";
