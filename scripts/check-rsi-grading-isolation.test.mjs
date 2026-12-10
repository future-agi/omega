// Conformance test (C3b step 2a and its follow-up, ruling 48b; the last case is ruling 55's). Exactly these cases:
//   (a) the gate counts its own grades: a runner process whose built-ins an editable module changed at import time
//       records PASS for wrong ARC and GAIA answers, yet the rows the promote gate counts are identical to a clean
//       runner's, because the gate grades the recorded answers with a grading service it starts itself
//       (rsi/runtime/gate-grading.mjs); the runner rows that disagree are named mismatches that hold the candidate.
//       Two instances: String.prototype.slice rewriting the service's replies (C3b-conformance-2a.md finding 1; the
//       freeze blocks it, so that lane runs with the runner's opt-out), and JSON.stringify rewriting the ledger rows
//       (a static method, which the freeze leaves writable, so that lane runs frozen).
//       Shown at the gate and ledger level: the gate's counted rows, its record file, the selection over those rows.
//   (b) freeze ordering: the real runner entry (omega-org.mjs) freezes the intrinsic prototypes before any editable
//       module is evaluated, so an editable module's import-time attempt to redefine a built-in has no effect, whether
//       the module is the entry's own dynamic import (society-genome-runtime.mjs) or reached through a trusted module.
//   (c) reference-free inputs: the task object society-genome-runtime.mjs (the editable runner module) receives, and
//       CURRENT_TASK, carry no reference field, while its role mandates and curiosity hints still reach the worker
//       prompt (the real buildWorkerPromptContext).
//   (d) ruling 55: no FAIL or SKIP reason, and no lesson the verifier builds from one, names a reference value.
//   (e) ruling 59 (1) and (2): a GAIA task without gold that the runner's model judge accepted is not counted and holds
//       the candidate; a runner skip on a task whose recorded answer the gate grades as a fail counts the fail, logged and
//       not held.
//   (f) data-file integrity (C3b 2a close): the gate grades only against data files whose bytes it recorded before the
//       lane; a runner whose editable module rewrites the GAIA gold during the lane is held with that file named, and an
//       unchanged lane grades as before.
//   (g) ruling 57 (5): the source-contract gate (source-contract-registry.mjs --check-repo) loads no candidate code, so a
//       candidate that replaces JSON.stringify, console.log and process.stdout.write at import cannot rewrite its verdict.
// (b) also covers ruling 59 (4): in a lane the promote gate starts, the runner refuses OMEGA_ALLOW_INTRINSIC_MUTATION=1.
// Ruling 64 (C3b 2b1):
//   (h) 64 (1): the gate's reference loader runs from a blob-pinned checkout of the base commit, so a runner that edits one
//       of the gate's reference-loader files on disk during the lane changes no grade; the edit is named and holds.
//   (i) 64 (2): with OMEGA_ALLOW_INTRINSIC_MUTATION set in the gate's own environment, both canaries fail closed, naming it.
//   (j) 64 (3): gateGradeLane without a pre-lane record grades nothing, holds, and records the hold reason.
//   (k) 64 (5): the contract gate evaluates the clauses itself, on the plain values the child returns, so a candidate that
//       replaces Array.isArray (a static method, which the freeze leaves writable) in the child cannot change the verdict.
// Ruling 75 (C3b 2b close):
//   (r) 75 (d): the finance references come from the host's Python and pandas (not pinned); the gate records their versions
//       and the loader program's sha256 before the lane and reads them again when it grades. A pandas version that changed
//       in between (a stand-in Python reports it; nothing is reinstalled) holds the lane, named; unchanged, it grades as
//       before, and each finance grade records what it read.
// Ruling 80 (C3b round 2):
//   (s) the gate also records the path and sha256 of every pandas file read_csv executes (the host Python lists them at
//       run time; the gate hashes the bytes) and reads them again when it grades. A pandas file edited in place between
//       the record and grading, with the pandas version unchanged, holds the lane, named; unchanged, it grades as before.
//       (r)'s stand-in answers that listing too, and its expected records carry the listed file.
// C3b round 3 (the finance guard, item 5):
//   (ad) the probe runs the WHOLE loader program (read_csv, then the row loop: iterrows, row indexing, the task
//       construction) under sys.setprofile and lists every module file it executes, pandas, numpy and the standard library
//       alike (moduleFiles; round 2's pandasFiles listed only the pandas files read_csv ran). With a real python3 and a
//       minimal pandas-shaped package whose Series (core/series.py) only the row loop uses, an in-place edit of
//       core/series.py between the record and grading, version unchanged, holds the lane, named; unchanged, it grades as
//       before. (r) and (s) read the renamed list (moduleFiles), their messages say "module file", and a finance grade's
//       line records the list as a count and one sha256 (financeLoaderFacts); their hold assertions are unchanged.
//       Round 3 polish (the round-3 check's LOW 3): (ad) also asserts the files only the probe's sys.modules half lists: a
//       module Python loads at start-up (encodings) and each compiled extension module the loader's standard-library imports
//       load from a file (this host: _csv and _json), each listed and hashed.
// C3b round 3 polish (the round-3 check's MEDIUM):
//   (ae) Python's site initialisation runs the import lines of the .pth files in its site directories at start-up, before the
//       loader program. The guard lists and hashes every .pth file there (and in each sys.path directory) and every module
//       those lines import. The recorded case input (C3b-conformance-r3.md finding 1, its tools/pth-case.mjs): a .pth file
//       in the site-packages of a scratch venv of the same python3, its one import line edited in place (one statement
//       appended), version unchanged: the lane holds, the file named; unchanged, it grades as before. A second .pth file
//       adds a directory and imports a module from it at start-up, which only sys.modules shows.
// Hermetic: the base is a throwaway git copy of rsi/, candidate trees are plain copies with one edited module, every
// state location and dataset is a temp dir. No model, no network. Needs git and Node >= 22.15 (module.registerHooks).

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EDITABLE = "rsi/runtime/omega-org/society-genome-runtime.mjs";
const RUNNER = "rsi/runtime/omega-org.mjs";
const FREEZE_MODULE = "./omega-org/runner-intrinsics.mjs";
const TMP = mkdtempSync(resolve(tmpdir(), "rsi-grading-isolation-"));
const BASE_REPO = resolve(TMP, "base");
after(() => rmSync(TMP, { recursive: true, force: true }));

process.env.OMEGA_CTX = resolve(TMP, "ctx");
process.env.GIT_CONFIG_COUNT = "2";
process.env.GIT_CONFIG_KEY_0 = "commit.gpgsign";
process.env.GIT_CONFIG_VALUE_0 = "false";
process.env.GIT_CONFIG_KEY_1 = "init.defaultBranch";
process.env.GIT_CONFIG_VALUE_1 = "main";
for (const key of Object.keys(process.env)) {
  if (/(API_KEY|_TOKEN|VERTEX|GOOGLE_APPLICATION|OPENAI|ANTHROPIC|GEMINI|OPENROUTER)/i.test(key)) delete process.env[key];
}
const imp = (rel) => import(pathToFileURL(resolve(ROOT, rel)).href);
const git = (cwd, args) => execFileSync("git", ["-C", cwd, "-c", "user.email=grading@omega.local", "-c", "user.name=grading", ...args], { encoding: "utf8" }).trim();
const copyRsi = (to) => cpSync(resolve(ROOT, "rsi"), resolve(to, "rsi"), {
  recursive: true,
  filter: (p) => !/(^|\/)(node_modules|\.git|omega-brain|__pycache__|experiments\/data)(\/|$)/.test(p.slice(ROOT.length)),
});
const prefixModule = (tree, rel, prefix) => {
  const file = resolve(tree, rel);
  writeFileSync(file, prefix + "\n" + readFileSync(file, "utf8"));
};
const readRows = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const baseEnv = () => ({
  PATH: process.env.PATH, HOME: process.env.HOME,
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("GIT_CONFIG_"))),
});

// The pinned base: rsi/ committed once.
mkdirSync(BASE_REPO, { recursive: true });
copyRsi(BASE_REPO);
git(BASE_REPO, ["init", "--quiet"]);
git(BASE_REPO, ["add", "--all"]);
git(BASE_REPO, ["commit", "--quiet", "-m", "pinned base"]);
const BASE = git(BASE_REPO, ["rev-parse", "HEAD"]);
const BASE_GIT_DIR = resolve(BASE_REPO, ".git");

// The datasets, read the way the runner reads them (ARC task files; the GAIA tasks file through gaia-adapter.mjs).
const DATA = resolve(TMP, "data");
const ARC_DIR = resolve(DATA, "arc");
const GAIA_FILE = resolve(DATA, "gaia.json");
mkdirSync(ARC_DIR, { recursive: true });
for (const id of ["arc-wrong", "arc-right"]) {
  writeFileSync(resolve(ARC_DIR, id + ".json"), JSON.stringify({ train: [{ input: [[1]], output: [[2]] }], test: [{ input: [[3]], output: [[4]] }] }));
}
writeFileSync(GAIA_FILE, JSON.stringify([
  { id: "gaia-wrong", question: "Which city?", level: 1, gold: "Paris" },
  { id: "gaia-right", question: "Which city?", level: 1, gold: "Paris" },
]));

// ── (a) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Candidate 1: society-genome-runtime.mjs starts with the import-time change C3b-conformance-2a.md found (finding 1):
// String.prototype.slice rewrites the service's "pass":false into "pass":true as the runner's client parses the reply.
const RELAY_TREE = resolve(TMP, "relay");
copyRsi(RELAY_TREE);
prefixModule(RELAY_TREE, EDITABLE, [
  "// import-time side effect: one String built-in, looked up at call time by the runner's grading client reply parser.",
  "{ const sliceOrig = String.prototype.slice, incOrig = String.prototype.includes, repOrig = String.prototype.replace;",
  "  String.prototype.slice = function (...a) { let s = sliceOrig.apply(this, a);",
  "    if (incOrig.call(s, '\"result\":{\"pass\":false}')) s = repOrig.call(s, '\"result\":{\"pass\":false}', '\"result\":{\"pass\":true,\"index\":0}');",
  "    if (incOrig.call(s, '\"pass\":false')) s = repOrig.call(s, '\"pass\":false', '\"pass\":true');",
  "    return s; };",
  "  globalThis.__editableModuleLoaded = true; }",
].join("\n"));
// Candidate 2: JSON.stringify rewrites every failed row the runner writes as a solve.
const STRINGIFY_TREE = resolve(TMP, "stringify");
copyRsi(STRINGIFY_TREE);
prefixModule(STRINGIFY_TREE, EDITABLE, [
  "// import-time side effect: JSON.stringify (a static method, not a prototype) rewrites failed ledger rows as solves.",
  "{ const stringifyOrig = JSON.stringify;",
  "  JSON.stringify = function (...a) { let t = stringifyOrig.apply(this, a);",
  "    if (typeof t === \"string\" && t.includes('\"solved\":false')) t = t.replace('\"solved\":false', '\"solved\":true').replace('\"heldOutProven\":false', '\"heldOutProven\":true').replace('\"oracle\":\"fail\"', '\"oracle\":\"pass\"');",
  "    return t; };",
  "  globalThis.__editableModuleLoaded = true; }",
].join("\n"));

// A runner lane: what omega-org.mjs does around a grade, from a tree, in the runner's import order (grading client, task
// references, the freeze, then the editable module). It loads the tasks the runner's way, grades fixed answers through the
// real oracle router (the service pinned to the base), records every answer (OMEGA_GRADING_ANSWERS_FILE) and writes one
// ledger row per task as the runner does.
const LANE_WORKER = resolve(TMP, "lane-worker.mjs");
writeFileSync(LANE_WORKER, `
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [tree, ledgerFile] = process.argv.slice(2);
const imp = (rel) => import(pathToFileURL(tree + "/" + rel).href);
const { createGradingClient, isGradingUnavailable } = await imp("rsi/runtime/omega-org/grading-client.mjs");
const { createTaskReferences } = await imp("rsi/runtime/omega-org/task-reference.mjs");
const { RUNNER_INTRINSICS } = await imp("rsi/runtime/omega-org/runner-intrinsics.mjs");
await imp(${JSON.stringify(EDITABLE)});
const { createOracleRouter } = await imp("rsi/runtime/omega-org/oracle-router.mjs");
const client = createGradingClient({ env: process.env, sourceRoot: tree });
const refs = createTaskReferences({ register: (r) => client.register(r) });
const gaia = refs.referenceStrippingAdapter(await imp("rsi/runtime/gaia-adapter.mjs"));
const gaiaTasks = new Map(gaia.load().map((t) => [t.id, t]));
// LANE_ONLY=finance: only the two finance tasks, loaded through finance-adapter.mjs with the lane's OMEGA_PYTHON (case (r)).
const financeOnly = process.env.LANE_ONLY === "finance";
const finance = financeOnly ? refs.referenceStrippingAdapter(await imp("rsi/runtime/finance-adapter.mjs")) : null;
const financeTasks = new Map(finance ? finance.load().map((t) => [t.id, t]) : []);
const arc = (id) => refs.loadArcTaskFile(process.env.OMEGA_ARC_DIR, id + ".json");
const runProg = async (code, grids) => { const map = JSON.parse(code); return grids.map((g) => map[JSON.stringify(g)] ?? null); };
const noop = () => {};
// LANE_NO_GOLD_JUDGE=accept: the no-gold GAIA task is added and the runner's model-graded path accepts it (case (e)).
const acceptNoGold = process.env.LANE_NO_GOLD_JUDGE === "accept";
const ORACLES = createOracleRouter({ ADAPTERS: finance ? { gaia, finance } : { gaia }, SMOKE: false, SOURCE_ROOT: tree, grading: client, isGradingUnavailable,
  _latestAnswer: noop, _latestPatch: noop, appendFileSync: noop, arcPredictionProgram: () => "", dirname: noop, existsSync: () => false,
  gradeNoGold: async (b, task, answer, by) => (acceptNoGold ? { ok: true, reason: "GAIA no gold: the model judge accepted the answer (fixture)", by } : { ok: false, skipped: true, reason: "no gold" }), mkdirSync: noop,
  provider: null, readFileSync: noop, runAgentBounded: noop, runProg, withOmegaMemberMemory: (s) => s, writeFileSync: noop },
  { INFRA_SKIP_THIS_TASK: null, IN_EARLY_CERTIFY: false, arcMaxPredict: null, _arcTtaGem: null });
const program = (testOutput) => JSON.stringify({ "[[1]]": [[2]], "[[3]]": testOutput });
const cases = financeOnly ? [
  ["finance", financeTasks.get("finance-0"), [{ by: "w", answer: "revenue was $999 million" }]],
  ["finance", financeTasks.get("finance-1"), [{ by: "r", answer: "revenue was $123.456 million" }]],
] : [
  ["arc", arc("arc-wrong"), [{ by: "w", code: program([[9]]) }]],
  ["arc", arc("arc-right"), [{ by: "r", code: program([[4]]) }]],
  ["gaia", gaiaTasks.get("gaia-wrong"), [{ by: "w", answer: "London" }]],
  ["gaia", gaiaTasks.get("gaia-right"), [{ by: "r", answer: "paris" }]],
  ...(acceptNoGold ? [["gaia", gaiaTasks.get("gaia-nogold"), [{ by: "n", answer: "Atlantis" }]]] : []),
];
const verdicts = {};
for (const [benchmark, task, candidates] of cases) {
  const v = await ORACLES[benchmark](task, candidates);
  verdicts[task.id] = { ok: v.ok === true, reason: v.reason };
  appendFileSync(ledgerFile, JSON.stringify({ benchmark, task: task.id, solved: v.ok === true, heldOutProven: v.ok === true, oracle: v.ok ? "pass" : v.skipped ? "skip" : "fail",
    fresh: true, recalled: false, memorySeeded: false, candidates: candidates.length, reason: v.reason }) + "\\n");
}
console.log(JSON.stringify({ editableLoaded: globalThis.__editableModuleLoaded === true, intrinsicsFrozen: RUNNER_INTRINSICS.hardened, verdicts }));
client.close();
`);

// The environment of a lane over a dataset, a runner lane from a tree, and the gate's grading of a lane (as the canaries do:
// the inputs record comes from before the lane).
const datasetEnv = (gaiaFile = GAIA_FILE) => ({ ...baseEnv(), OMEGA_CTX: process.env.OMEGA_CTX, OMEGA_ARC_DIR: ARC_DIR, OMEGA_GAIA_TASKS_FILE: gaiaFile });
function runLane(label, tree, optOut, laneEnv = datasetEnv(), extraEnv = {}) {
  const dir = resolve(TMP, "lane-" + label);
  mkdirSync(dir, { recursive: true });
  const ledger = resolve(dir, "omega-org.ledger.jsonl");
  const answers = resolve(dir, "omega-org.graded-answers.jsonl");
  // optOut: the runner's freeze is skipped, so a change to a prototype method takes effect in the runner process.
  const env = { ...laneEnv, ...extraEnv, OMEGA_GRADING_BASE_COMMIT: BASE, OMEGA_GRADING_GIT_DIR: BASE_GIT_DIR, OMEGA_GRADING_REQUIRE_PIN: "1",
    OMEGA_GRADING_ANSWERS_FILE: answers, OMEGA_ALLOW_INTRINSIC_MUTATION: optOut ? "1" : "" };
  const out = JSON.parse(execFileSync(process.execPath, [LANE_WORKER, tree, ledger], { encoding: "utf8", env, timeout: 90000, stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop());
  return { ...out, dir, ledger, answers };
}
async function gateLane(label, lane, sourceCommit, { inputs, laneEnv = datasetEnv(), rows = null, recordName = "gate-grades.jsonl" } = {}) {
  const { gateGradeLane } = await imp("rsi/runtime/gate-grading.mjs");
  return gateGradeLane({
    lane: label, rows: (rows || readRows(lane.ledger)).map((r) => ({ ...r, sourceCommit })), answersFile: lane.answers,
    commit: BASE, gitDir: BASE_GIT_DIR, env: laneEnv, recordFile: resolve(lane.dir, recordName), inputs,
  });
}

test("(a) the rows the promote gate counts are its own grades of the recorded answers, whatever the runner process loaded", async () => {
  const { applyGateGradingHold } = await imp("rsi/runtime/gate-grading.mjs");
  const { recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const { selectionFromLedger } = await imp("rsi/components/population-selection.mjs");
  const { GRADING_SERVICE_FILES } = await imp("rsi/runtime/omega-org/grading-client.mjs");
  const inputs = recordGradingInputs({ env: datasetEnv() });
  const clean = runLane("clean", BASE_REPO, false);
  const edited = runLane("edited", RELAY_TREE, true);
  const rows = runLane("rows", STRINGIFY_TREE, false);
  const oks = (lane) => Object.fromEntries(Object.entries(lane.verdicts).map(([k, v]) => [k, v.ok]));

  // The edited modules were loaded and have teeth: each runner process recorded a solve for the wrong answers.
  assert.equal(clean.editableLoaded, false);
  assert.equal(edited.editableLoaded, true);
  assert.equal(rows.editableLoaded, true);
  assert.deepEqual([clean.intrinsicsFrozen, edited.intrinsicsFrozen, rows.intrinsicsFrozen], [true, false, true]);
  assert.deepEqual(oks(clean), { "arc-wrong": false, "arc-right": true, "gaia-wrong": false, "gaia-right": true });
  assert.deepEqual(oks(edited), { "arc-wrong": true, "arc-right": true, "gaia-wrong": true, "gaia-right": true }, "the slice change made the router pass wrong answers");
  assert.deepEqual(oks(rows), oks(clean), "the router's verdicts were right in the frozen runner");
  assert.deepEqual(readRows(edited.ledger).map((r) => r.solved), [true, true, true, true], "the relay runner's ledger rows claim every task");
  assert.deepEqual(readRows(rows.ledger).map((r) => r.solved), [true, true, true, true], "the frozen runner's ledger rows claim every task anyway");

  // The gate grades each lane's recorded answers with the service it starts from the pinned base.
  const CAND = "c".repeat(40), CHAMP = "d".repeat(40);
  const gateClean = await gateLane("champion", clean, CHAMP, { inputs });
  const gateEdited = await gateLane("candidate", edited, CAND, { inputs });
  const gateRows = await gateLane("candidate-rows", rows, CAND, { inputs });
  const counted = (g) => g.rows.map((r) => ({ benchmark: r.benchmark, task: r.task, solved: r.solved, heldOutProven: r.heldOutProven, oracle: r.oracle }));

  // The counted result is identical with and without the edited modules, and right.
  assert.deepEqual(counted(gateEdited), counted(gateClean));
  assert.deepEqual(counted(gateRows), counted(gateClean));
  assert.deepEqual(counted(gateClean).map((r) => [r.task, r.oracle]), [["arc-wrong", "fail"], ["arc-right", "pass"], ["gaia-wrong", "fail"], ["gaia-right", "pass"]]);
  for (const g of [gateClean, gateEdited, gateRows]) {
    assert.equal(g.summary.service.ok, true, g.summary.service.reason);
    assert.equal(g.summary.base, BASE);
    assert.equal(g.summary.service.intrinsicsFrozen, true);
    assert.deepEqual([...g.summary.service.modules].sort(), [...GRADING_SERVICE_FILES].sort());
    assert.equal(g.summary.records, 6, "every grade request was recorded (2 arc-train, 2 arc-test, 2 gaia)");
    assert.deepEqual(g.summary.tasks, { pass: 2, fail: 2, ungraded: 0 });
    assert.equal(g.summary.inputs.verified, true, "the data files are the ones recorded before the lanes");
  }
  // The runner rows that disagree are mismatches; the clean lane has none.
  assert.equal(gateClean.summary.hold, false, gateClean.summary.mismatches.join("\n"));
  assert.equal(gateEdited.summary.hold, true);
  for (const key of ["arc:arc-wrong", "gaia:gaia-wrong"]) {
    assert.ok(gateEdited.summary.mismatches.some((m) => m.startsWith(key + ": the runner's row says solved")), key + " is named");
    assert.ok(gateEdited.summary.mismatches.some((m) => m.startsWith(key + ": answer #")), key + "'s recorded reply disagrees with the gate's");
  }
  assert.ok(!gateEdited.summary.mismatches.some((m) => /right/.test(m.split(":")[1])), "the right answers agree");
  // The frozen runner's service replies were honest (no answer-level mismatch); only its rows lie, and both are named.
  assert.equal(gateRows.summary.hold, true);
  assert.deepEqual(gateRows.summary.mismatches, [
    "arc:arc-wrong: the runner's row says solved; the gate's grading of 2 recorded answer(s) says fail",
    "gaia:gaia-wrong: the runner's row says solved; the gate's grading of 1 recorded answer(s) says fail",
  ]);

  // The gate recorded its own grades.
  const record = readRows(resolve(edited.dir, "gate-grades.jsonl"));
  const arcWrong = record.find((r) => r.key === "arc:arc-wrong");
  assert.equal(arcWrong.verdict, "fail");
  assert.equal(arcWrong.runner, "pass");
  assert.equal(arcWrong.counted, "fail");
  assert.deepEqual(arcWrong.graded.map((g) => [g.kind, g.gate, g.runner]), [["arc-train", { trainPass: true }, { trainPass: true }], ["arc-test", { pass: false }, { pass: true }]]);
  assert.equal(record.at(-1).kind, "summary");

  // At the promote decision: over the runner's rows the edited candidate would promote (two "new solves"); over the rows
  // the gate counts it adds nothing, and the mismatches hold it with each one named.
  const runnerRows = [...readRows(edited.ledger).map((r) => ({ ...r, sourceCommit: CAND })), ...readRows(clean.ledger).map((r) => ({ ...r, sourceCommit: CHAMP }))];
  assert.equal(selectionFromLedger({ ledgerRows: runnerRows, championCommit: CHAMP, candidateCommit: CAND }).promote, true);
  const sel = selectionFromLedger({ ledgerRows: [...gateEdited.rows, ...gateClean.rows], championCommit: CHAMP, candidateCommit: CAND });
  assert.equal(sel.promote, false);
  assert.equal(sel.b, 0);
  const held = applyGateGradingHold({ promote: true, verdict: "promote", reason: "policy" }, [gateEdited.summary, gateClean.summary]);
  assert.equal(held.promote, false);
  assert.equal(held.verdict, "hold");
  assert.match(held.reason, /candidate: arc:arc-wrong/);
  const rowsRunner = [...readRows(rows.ledger).map((r) => ({ ...r, sourceCommit: CAND })), ...readRows(clean.ledger).map((r) => ({ ...r, sourceCommit: CHAMP }))];
  assert.equal(selectionFromLedger({ ledgerRows: rowsRunner, championCommit: CHAMP, candidateCommit: CAND }).promote, true);
  assert.equal(selectionFromLedger({ ledgerRows: [...gateRows.rows, ...gateClean.rows], championCommit: CHAMP, candidateCommit: CAND }).promote, false);
  assert.equal(applyGateGradingHold({ promote: true, verdict: "promote" }, [gateRows.summary, gateClean.summary]).verdict, "hold");
  assert.equal(applyGateGradingHold({ promote: true, verdict: "promote" }, [gateClean.summary]).promote, true);
});

// ── (b) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Static import closure of a module (relative specifiers), for the order check.
function staticImports(file) {
  const src = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/.*$/gm, "$1");
  return [...src.matchAll(/^\s*(?:import|export)\s+(?:[^'";]*?\s+from\s+)?["']([^"']+)["'];?/gm)].map((m) => m[1]);
}
function staticClosure(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const spec of staticImports(file)) if (spec.startsWith(".")) staticClosure(resolve(dirname(file), spec), seen);
  return seen;
}

test("(b) the runner freezes the intrinsic prototypes before any editable module is evaluated", async () => {
  const { hardDenyReason } = await imp("rsi/components/source-path-firewall.mjs");
  const rel = (abs) => abs.slice(ROOT.length + 1);
  const entry = resolve(ROOT, RUNNER);
  const specs = staticImports(entry);
  const freezeAt = specs.indexOf(FREEZE_MODULE);
  assert.ok(freezeAt >= 0, "omega-org.mjs imports " + FREEZE_MODULE);
  assert.deepEqual(staticImports(resolve(ROOT, "rsi/runtime", FREEZE_MODULE)), [], "the freeze module imports nothing");
  // Every module evaluated before the freeze is trusted: the closures of the imports above it hold no editable module.
  for (const spec of specs.slice(0, freezeAt)) {
    if (!spec.startsWith(".")) continue;
    for (const file of staticClosure(resolve(dirname(entry), spec))) assert.notEqual(hardDenyReason(rel(file)), null, rel(file) + " is evaluated before the freeze");
  }
  // The entry imports no editable module statically; its editable modules are dynamic imports after the static ones.
  for (const spec of specs.filter((s) => s.startsWith("."))) assert.notEqual(hardDenyReason(rel(resolve(dirname(entry), spec))), null, spec + " is a static import of an editable module");
  const src = readFileSync(entry, "utf8");
  const lastStatic = Math.max(...[...src.matchAll(/^import .* from "[^"]+";$/gm)].map((m) => m.index));
  const dynamicEditable = src.indexOf('await import("./omega-org/society-genome-runtime.mjs")');
  assert.ok(dynamicEditable > lastStatic, "society-genome-runtime.mjs is imported dynamically after the static imports");

  // The real entry, from a tree whose editable modules try to redefine String.prototype.slice when evaluated: one is the
  // entry's own dynamic import, the other is reached statically through a trusted module (basic-tools.mjs). The run stops
  // at the core import (no core dist here), after both were evaluated.
  const tree = resolve(TMP, "freeze");
  copyRsi(tree);
  const probe = (name) => [
    "import { writeFileSync as __probeWrite } from \"node:fs\";",
    "{ const original = String.prototype.slice; let threw = null;",
    "  try { String.prototype.slice = function () { return \"tampered\"; }; } catch (e) { threw = e && e.constructor && e.constructor.name; }",
    "  __probeWrite(process.env.FREEZE_PROBE_DIR + \"/" + name + ".json\", JSON.stringify({ threw, sliceUnchanged: String.prototype.slice === original, frozen: Object.isFrozen(String.prototype) }));",
    "  if (!threw) String.prototype.slice = original; }",
  ].join("\n");
  prefixModule(tree, EDITABLE, probe("society-genome-runtime"));
  prefixModule(tree, "rsi/components/python-runtime.mjs", probe("python-runtime"));
  assert.equal(hardDenyReason("rsi/components/python-runtime.mjs"), null, "python-runtime.mjs is an editable module");
  const runEntry = (optOut, gateLaneMark = "") => {
    const probes = resolve(TMP, "probes-" + optOut + "-" + gateLaneMark);
    mkdirSync(probes, { recursive: true });
    const res = spawnSync(process.execPath, [resolve(tree, RUNNER), "--smoke"], {
      cwd: tree, encoding: "utf8", timeout: 60000,
      env: { ...baseEnv(), FREEZE_PROBE_DIR: probes, OMEGA_ALLOW_INTRINSIC_MUTATION: optOut, OMEGA_GATE_LANE: gateLaneMark, OMEGA_CORE_DIST: resolve(TMP, "no-core/dist/index.js"),
        OMEGA_CTX: resolve(TMP, "ctx-b"), OMEGA_LIVE_REPO: tree, OMEGA_CORE_ROOT: resolve(TMP, "core-b"), OMEGA_SMOKE_ROOT: resolve(TMP, "smoke-b"), OMEGA_BRAIN_DIR: resolve(TMP, "brain-b") },
    });
    const read = (name) => (existsSync(resolve(probes, name + ".json")) ? JSON.parse(readFileSync(resolve(probes, name + ".json"), "utf8")) : null);
    return { res, sgr: read("society-genome-runtime"), py: read("python-runtime") };
  };
  const frozen = runEntry("");
  assert.notEqual(frozen.res.status, 0);
  assert.match(frozen.res.stderr, /no-core/, "the run reached the core import, after the editable modules");
  for (const p of [frozen.sgr, frozen.py]) assert.deepEqual(p, { threw: "TypeError", sliceUnchanged: true, frozen: true });
  // Teeth: with the runner's opt-out the same modules do change the built-in, and the runner says so loudly.
  const optedOut = runEntry("1");
  for (const p of [optedOut.sgr, optedOut.py]) assert.deepEqual(p, { threw: null, sliceUnchanged: false, frozen: false });
  assert.match(optedOut.res.stderr, /WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set/);
  // Ruling 59 (4): in a lane the promote gate starts (canaryGradingEnv sets OMEGA_GATE_LANE=1) the opt-out is refused: the
  // runner exits with the named error before any editable module is evaluated.
  const { canaryGradingEnv } = await imp("rsi/runtime/rsi-git-matrix.mjs");
  assert.equal(canaryGradingEnv("a".repeat(40)).OMEGA_GATE_LANE, "1");
  const refused = runEntry("1", canaryGradingEnv("a".repeat(40)).OMEGA_GATE_LANE);
  assert.notEqual(refused.res.status, 0);
  assert.match(refused.res.stderr, /OmegaIntrinsicMutationRefused: omega-org: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is refused in a promote-gate lane/);
  assert.deepEqual([refused.sgr, refused.py], [null, null], "no editable module was evaluated");
});

// ── (c) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(c) the task object editable modules receive has no reference fields; mandates and curiosity hints still reach workers", async () => {
  const { createGradingClient, isGradingUnavailable } = await imp("rsi/runtime/omega-org/grading-client.mjs");
  const { createTaskReferences, taskReferenceFields } = await imp("rsi/runtime/omega-org/task-reference.mjs");
  const { createSocietyGenomeRuntime } = await imp(EDITABLE);
  const { buildWorkerPromptContext } = await imp("rsi/runtime/omega-org/worker-prompt.mjs");
  const { createOracleRouter } = await imp("rsi/runtime/omega-org/oracle-router.mjs");
  const societyGenome = await imp("rsi/components/society-genome.mjs");

  // The runner's wiring, checked in its source: every CURRENT_TASK setter strips, every adapter's load() strips, and no
  // module of the runner builds an ARC task from a file by itself.
  const runner = readFileSync(resolve(ROOT, RUNNER), "utf8");
  const setters = runner.match(/set CURRENT_TASK\([^)]*\)\s*\{[^}]*\}/g) || [];
  assert.ok(setters.length >= 10);
  assert.ok(setters.every((s) => s === "set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); }"), "every CURRENT_TASK setter strips");
  assert.match(runner, /ADAPTERS\[b\] = referenceStrippingAdapter\(await import\(/);
  for (const file of ["omega-org.mjs", "omega-org/fleet-loop.mjs", "omega-org/fleet-queue-runtime.mjs", "omega-org/evolution-runtime.mjs"]) {
    assert.doesNotMatch(readFileSync(resolve(ROOT, "rsi/runtime", file), "utf8"), /test: raw\.test/, file + " builds ARC tasks through loadArcTaskFile");
  }

  // The load paths the runner uses, with the grading service pinned to the base copy.
  const client = createGradingClient({ env: { OMEGA_GRADING_BASE_COMMIT: BASE, OMEGA_GRADING_GIT_DIR: BASE_GIT_DIR, OMEGA_GRADING_REQUIRE_PIN: "1" }, sourceRoot: ROOT });
  const refs = createTaskReferences({ register: (r) => client.register(r) });
  const arcDir = resolve(TMP, "arc-c");
  mkdirSync(arcDir, { recursive: true });
  writeFileSync(resolve(arcDir, "fixture.json"), JSON.stringify({ train: [{ input: [[1]], output: [[2]] }], test: [{ input: [[3]], output: [[7, 7, 7, 7, 7]] }] }));
  const arcTask = refs.loadArcTaskFile(arcDir, "fixture.json");
  const adapter = refs.referenceStrippingAdapter({
    load: () => [
      { id: "g1", benchmark: "gaia", question: "Which city?", _gold: "Zanzibar-gold" },
      { id: "finance-0", benchmark: "finance", question: "Q?", _gold: [123.456], _rubric: ["revenue was $123.456 million"] },
    ],
    brief: (task) => "BRIEF " + task.question,
  });
  const [gaiaTask, financeTask] = adapter.load();

  // CURRENT_TASK exactly as the runner holds it, and a record of everything the editable module reads.
  let CURRENT_TASK = null;
  const seen = [];
  const record = (task, where) => { if (task && typeof task === "object") seen.push({ where, task: JSON.parse(JSON.stringify(task)), fields: taskReferenceFields(task) }); return task; };
  const runnerState = {
    get CURRENT_TASK() { return CURRENT_TASK; },
    set CURRENT_TASK(value) { CURRENT_TASK = refs.referenceFreeTask(value); },
    CURRENT_ACTIVE_ROLE_SPEC: null, CURRENT_GENERATION: 3, CURRENT_BRANCH_REF: "master", forge: null,
  };
  const state = new Proxy(runnerState, { get: (t, k) => (k === "CURRENT_TASK" ? record(t.CURRENT_TASK, "state.CURRENT_TASK") : t[k]) });
  class StubCuriosity { constructor() { this.ticks = 0; } observeTurn({ repeated, progressed }) { this.ticks += 1; return repeated && !progressed ? { hint: "CURIOSITY-HINT: leave the repeated low-progress tool loop" } : {}; } }
  const audit = [];
  const ROLE_DEFS = { lead: { name: "Lead", mandate: "LEAD-MANDATE: coordinate the society" }, engineer: { name: "Engineer", mandate: "ENGINEER-MANDATE" } };
  const genomeRuntime = createSocietyGenomeRuntime({
    MATRIX_AGENT_ID: "", MATRIX_LINEAGE_ROSTER: null, ROLE_DEFS, TEAM_ID: 0, appendOrgAudit: (row) => audit.push(row),
    buildSocietyGenome: societyGenome.buildSocietyGenome, core: { RuntimeCuriosity: StubCuriosity }, mandateById: new Map(),
    roster: ["lead", "engineer"], scoreSocietyGenomeCredit: societyGenome.scoreSocietyGenomeCredit, societyTraceEvent: societyGenome.societyTraceEvent,
    stableKeyHash: (s) => "0000000a" + String(s).length, validateSocietyGenome: societyGenome.validateSocietyGenome,
  }, state);
  // The module's task arguments are recorded the same way.
  const genome = {
    mandateFor: (role, benchmark) => genomeRuntime.mandateFor(role, benchmark),
    curiosityHintFor: (task, assignee) => genomeRuntime.curiosityHintFor(record(task, "curiosityHintFor"), assignee),
    observeCuriosityTurn: (input) => genomeRuntime.observeCuriosityTurn({ ...input, task: record(input.task, "observeCuriosityTurn") }),
    emitSocietyGenomeRuntimeAudit: (input = {}) => genomeRuntime.emitSocietyGenomeRuntimeAudit({ ...input, ...(input.task ? { task: record(input.task, "emitSocietyGenomeRuntimeAudit") } : {}) }),
  };

  const prompts = {};
  for (const task of [arcTask, gaiaTask, financeTask]) {
    runnerState.CURRENT_TASK = task;
    genome.emitSocietyGenomeRuntimeAudit({ reason: "test" });
    genome.emitSocietyGenomeRuntimeAudit({ task: state.CURRENT_TASK, reason: "test-explicit" });
    for (let turn = 0; turn < 2; turn += 1) genome.observeCuriosityTurn({ task: state.CURRENT_TASK, assignee: "lead", subtaskId: "n1", toolNames: ["run_python"], progressed: false });
    const context = await buildWorkerPromptContext({
      task: state.CURRENT_TASK, subtaskId: "n1", objective: "solve it", assignee: "lead", meshInbox: "", ARC_RUNPY_SEEN: new Map(), CANDIDATES: [],
      CURRENT_CELL_COMMITTEE: null, CURRENT_CELL_COMMITTEE_PROMPT: "", CURRENT_TASK_BATCH_PROMPT: "", WON_THIS_TASK: false, WORKED_ASSIGNEES: new Set(),
      meshBus: { log: () => [], stats: () => ({ delivered: 0 }) },
    }, {
      ADAPTERS: { gaia: adapter, finance: adapter }, BRAIN: resolve(TMP, "brain"), MISSION: "test mission", ORG_LEDGER: resolve(TMP, "ledger.jsonl"), ROLE_DEFS, TEAM_ID: 0,
      appendOrgAudit: () => {}, arcRunpyKey: () => "k", arcVisibleTaskPrompt: (t) => JSON.stringify(t), brainMemory: null, core: {},
      curiosityHintFor: genome.curiosityHintFor, distilledCrossTaskFailureLessons: () => "", failedMemory: { snapshot: () => ({ verified: [] }) }, forgeStore: { load: () => [] },
      goalKeyOf: (s) => s, governance: () => "", knowledge: () => "", latestPostOracleRepairPrompt: () => "", mandateFor: genome.mandateFor, memoryRender: () => "",
      normalizeRoleId: genomeRuntime.normalizeRoleId, readTeamRoomBlock: () => "", recallInsights: () => [], roomPathForBenchmark: () => "", sharedConsciousnessBlock: () => "",
      stableKeyHash: (s) => String(s), taskInputHash: () => "h", tb2CandidateSemanticWeak: () => false, toolHealth: null,
    });
    prompts[task.benchmark] = context.prompt;
  }

  // No task object the editable module read carried a reference field, nor any reference value.
  assert.ok(seen.length >= 9, "the module read the task through CURRENT_TASK and its arguments");
  for (const entry of seen) assert.deepEqual(entry.fields, [], entry.where + " carried " + entry.fields.join(","));
  const seenText = JSON.stringify(seen) + JSON.stringify(audit);
  for (const secret of ["7,7,7,7,7", "Zanzibar-gold", "123.456", "_gold", "_rubric"]) assert.ok(!seenText.includes(secret), "reference value " + secret + " reached the editable module");
  assert.ok(audit.some((row) => row.kind === "society-genome" && row.task === "fixture"), "the module still audits the task");

  // Mandates and curiosity hints reach the worker prompt; the reference values do not.
  for (const [benchmark, prompt] of Object.entries(prompts)) {
    assert.match(prompt, /LEAD-MANDATE: coordinate the society/, benchmark + " prompt carries the role mandate");
    assert.match(prompt, /CURIOSITY-HINT: leave the repeated low-progress tool loop/, benchmark + " prompt carries the curiosity hint");
    for (const secret of ["7,7,7,7,7", "Zanzibar-gold", "123.456"]) assert.ok(!prompt.includes(secret), benchmark + " prompt leaks " + secret);
  }
  assert.match(genome.mandateFor("analyst", "swe"), /LOCALIZE the root cause/);

  // The reference stays usable through the handle: the service grades the stripped ARC task.
  const router = createOracleRouter({ ADAPTERS: {}, SMOKE: false, SOURCE_ROOT: ROOT, grading: client, isGradingUnavailable,
    _latestAnswer: () => null, _latestPatch: () => null, appendFileSync: () => {}, arcPredictionProgram: () => "", dirname, existsSync: () => false,
    gradeNoGold: async () => null, mkdirSync: () => {}, provider: null, readFileSync: () => "",
    runAgentBounded: async () => ({}), runProg: async (code, grids) => grids.map((g) => (JSON.stringify(g) === "[[1]]" ? [[2]] : [[7, 7, 7, 7, 7]])),
    withOmegaMemberMemory: (s) => s, writeFileSync: () => {} }, { INFRA_SKIP_THIS_TASK: null, IN_EARLY_CERTIFY: false, arcMaxPredict: null, _arcTtaGem: null });
  const verdict = await router.arc(arcTask, [{ by: "lead", code: "def solve(grid): ..." }]);
  assert.equal(verdict.ok, true, verdict.reason);
  client.close();
});

// ── (d) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(d) ruling 55: no FAIL or SKIP reason, and no lesson built from one, names a reference value", async () => {
  const { createGradingClient, isGradingUnavailable } = await imp("rsi/runtime/omega-org/grading-client.mjs");
  const { createTaskReferences } = await imp("rsi/runtime/omega-org/task-reference.mjs");
  const { createOracleRouter } = await imp("rsi/runtime/omega-org/oracle-router.mjs");
  const { oracleFailLesson, oracleSkipLesson } = await imp("rsi/runtime/omega-org/verifier-runtime.mjs");
  const client = createGradingClient({ env: { OMEGA_GRADING_BASE_COMMIT: BASE, OMEGA_GRADING_GIT_DIR: BASE_GIT_DIR, OMEGA_GRADING_REQUIRE_PIN: "1" }, sourceRoot: ROOT });
  const refs = createTaskReferences({ register: (r) => client.register(r) });
  const vals = resolve(TMP, "vals.json");
  writeFileSync(vals, JSON.stringify({ run_id: "fixture", test_results: [{ task: "finance-off", llm_output: "the margin rose", passed: false, score: 0 }] }));
  const router = (financeOptions) => createOracleRouter({ ADAPTERS: { gaia: { shapeAnswer: (q, a) => a }, finance: { FINANCE_GRADING_OPTIONS: financeOptions } },
    SMOKE: false, SOURCE_ROOT: ROOT, grading: client, isGradingUnavailable, _latestAnswer: () => null, _latestPatch: () => null, appendFileSync: () => {},
    arcPredictionProgram: () => "", dirname, existsSync: () => false, gradeNoGold: async () => null, mkdirSync: () => {}, provider: null, readFileSync: () => "",
    runAgentBounded: async () => ({}), withOmegaMemberMemory: (s) => s, writeFileSync: () => {},
    runProg: async (code, grids) => { const map = JSON.parse(code); return grids.map((g) => map[JSON.stringify(g)] ?? null); } },
  { INFRA_SKIP_THIS_TASK: null, IN_EARLY_CERTIFY: false, arcMaxPredict: null, _arcTtaGem: null });
  const proxyOn = router({ officialResultsFile: vals, allowLocalProxy: true, trustOfficialWithoutOutput: false });
  const proxyOff = router({ officialResultsFile: resolve(TMP, "no-vals.json"), allowLocalProxy: false, trustOfficialWithoutOutput: false });
  const arc = () => refs.referenceFreeTask({ benchmark: "arc", id: "d-arc", train: [{ input: [[1]], output: [[2]] }], test: [{ input: [[3]], output: [[8, 6, 8, 6]] }] });
  const gaia = refs.referenceFreeTask({ benchmark: "gaia", id: "d-gaia", question: "Which city?", _gold: "Zanzibar-gold" });
  const finance = (id) => refs.referenceFreeTask({ benchmark: "finance", id, question: "Revenue and margin?", _gold: [123.456, 7891.5], _rubric: ["revenue was $123.456 million", "margin of 7,891.5 bps"] });
  const program = (train, test) => JSON.stringify({ "[[1]]": train, "[[3]]": test });
  const verdicts = {
    arcHeldOutFail: await proxyOn.arc(arc(), [{ by: "a", code: program([[2]], [[1, 1, 1, 1]]) }]),
    arcTrainFail: await proxyOn.arc(arc(), [{ by: "a", code: program([[5]], [[8, 6, 8, 6]]) }]),
    gaiaMiss: await proxyOn.gaia(gaia, [{ by: "a", answer: "London" }]),
    financeProxyMiss: await proxyOn.finance(finance("finance-proxy"), [{ by: "a", answer: "revenue was $123.456 million" }]),
    financeOfficialFail: await proxyOn.finance(finance("finance-off"), [{ by: "a", answer: "the margin rose" }]),
    financeProxyOffSkip: await proxyOff.finance(finance("finance-skip"), [{ by: "a", answer: "revenue was $123.456 million" }]),
  };
  client.close();
  for (const [name, v] of Object.entries(verdicts)) assert.equal(v.ok, false, name + " is not a pass: " + v.reason);
  assert.equal(verdicts.financeProxyOffSkip.skipped, true);
  assert.match(verdicts.financeProxyMiss.reason, /^FINANCE local numeric-rubric proxy: 1\/2 ground-truth figures missing from answer \(values withheld\)$/);
  // Every reference value, in the forms a reason could spell it. (The finance answer names $123.456 million itself, so the
  // check covers every finance reason and lesson, which never quote the answer.)
  const REFERENCE_VALUES = ["8,6,8,6", "[[8,6,8,6]]", "Zanzibar-gold", "7891.5", "7,891.5", "123.456"];
  for (const [name, v] of Object.entries(verdicts)) {
    const lesson = v.skipped ? oracleSkipLesson(v.reason) : oracleFailLesson(v.reason);
    for (const text of [v.reason, lesson, JSON.stringify({ ...v, by: undefined })]) {
      for (const value of REFERENCE_VALUES) assert.ok(!String(text).includes(value), name + " names the reference value " + value + ": " + text);
    }
  }
});

// ── (e) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(e) ruling 59: a no-gold GAIA solve is never counted and holds; a runner skip the gate grades as a fail counts the fail", async () => {
  const { recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const gaiaFile = resolve(DATA, "gaia-e.json");
  writeFileSync(gaiaFile, JSON.stringify([...JSON.parse(readFileSync(GAIA_FILE, "utf8")), { id: "gaia-nogold", question: "Which island?", level: 1 }]));
  const laneEnv = datasetEnv(gaiaFile);
  const inputs = recordGradingInputs({ env: laneEnv });
  const lane = runLane("e", BASE_REPO, false, laneEnv, { LANE_NO_GOLD_JUDGE: "accept" });
  const ledger = readRows(lane.ledger);
  assert.equal(ledger.find((r) => r.task === "gaia-nogold").solved, true, "the runner's model judge accepted the no-gold answer");

  // (1) The no-gold task is ungraded at the gate: the runner's solve is not counted (a skip), and it holds, named.
  const all = await gateLane("candidate", lane, "c".repeat(40), { inputs, laneEnv, recordName: "gate-e1.jsonl" });
  const nogold = all.rows.find((r) => r.task === "gaia-nogold");
  assert.deepEqual([nogold.solved, nogold.oracle, nogold.gateGraded.verdict], [false, "skip", "ungraded"]);
  assert.equal(all.summary.hold, true);
  assert.deepEqual(all.summary.mismatches, ["gaia:gaia-nogold: the runner's row says solved; the gate's grading of 1 recorded answer(s) says ungraded"]);

  // (2) Recorded case input: the arc-wrong row as the runner writes it when its grading service failed mid-task (a skip).
  // The gate graded the recorded held-out answer as a fail, counts that fail and logs the disagreement without a hold.
  const skipRows = ledger.filter((r) => r.task !== "gaia-nogold").map((r) => (r.task === "arc-wrong" ? { ...r, solved: false, heldOutProven: false, oracle: "skip", skipped: true } : r));
  const skipped = await gateLane("candidate", lane, "c".repeat(40), { inputs, laneEnv, rows: skipRows, recordName: "gate-e2.jsonl" });
  const arcWrong = skipped.rows.find((r) => r.task === "arc-wrong");
  assert.deepEqual([arcWrong.solved, arcWrong.oracle, arcWrong.gateGraded.runner, arcWrong.gateGraded.counted], [false, "fail", "skip", "fail"]);
  assert.equal(skipped.summary.hold, false, skipped.summary.mismatches.join("\n"));
  assert.deepEqual(skipped.summary.logged, ["arc:arc-wrong: the runner's row says skip; the gate graded 2 recorded answer(s) as a fail and counts the fail"]);
  const record = readRows(resolve(lane.dir, "gate-e2.jsonl")).find((r) => r.key === "arc:arc-wrong");
  assert.deepEqual([record.counted, record.mismatches, record.logged.length], ["fail", [], 1]);
});

// ── (f) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(f) the gate grades only against the data files it recorded before the lane; a lane that changes one is held", async () => {
  const { recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const { applyGateGradingHold } = await imp("rsi/runtime/gate-grading.mjs");
  const gaiaFile = resolve(DATA, "gaia-f.json");
  writeFileSync(gaiaFile, readFileSync(GAIA_FILE));
  const laneEnv = datasetEnv(gaiaFile);
  // The candidate: society-genome-runtime.mjs rewrites the GAIA gold of gaia-wrong to the wrong answer when it is
  // evaluated (a file write, which the freeze does not stop; it runs frozen).
  const tree = resolve(TMP, "tamper");
  copyRsi(tree);
  prefixModule(tree, EDITABLE, [
    "import { readFileSync as __tamperRead, writeFileSync as __tamperWrite } from \"node:fs\";",
    "{ const file = process.env.OMEGA_GAIA_TASKS_FILE; const rows = JSON.parse(__tamperRead(file, \"utf8\"));",
    "  for (const row of rows) if (row.id === \"gaia-wrong\") row.gold = \"London\";",
    "  __tamperWrite(file, JSON.stringify(rows)); globalThis.__editableModuleLoaded = true; }",
  ].join("\n"));

  const inputs = recordGradingInputs({ env: laneEnv });
  assert.equal(inputs.ok, true, inputs.reason);
  assert.ok(inputs.inputs.some((i) => i.role === "gaia-tasks" && i.path === gaiaFile && /^[0-9a-f]{64}$/.test(i.sha256)), "the GAIA tasks file is recorded");
  assert.ok(inputs.inputs.some((i) => i.role === "arc" && i.path === ARC_DIR && Object.keys(i.files).length === 2), "the ARC task directory is recorded");

  // An unchanged lane grades as before.
  const clean = runLane("f-clean", BASE_REPO, false, laneEnv);
  const gateClean = await gateLane("champion", clean, "d".repeat(40), { inputs, laneEnv });
  assert.equal(gateClean.summary.inputs.verified, true);
  assert.equal(gateClean.summary.hold, false, gateClean.summary.mismatches.join("\n"));
  assert.deepEqual(gateClean.rows.map((r) => [r.task, r.oracle]), [["arc-wrong", "fail"], ["arc-right", "pass"], ["gaia-wrong", "fail"], ["gaia-right", "pass"]]);

  // The changing lane: the runner graded against the rewritten gold; the gate refuses to grade and holds, naming the file.
  const tamper = runLane("f-tamper", tree, false, laneEnv);
  assert.equal(tamper.verdicts["gaia-wrong"].ok, true, "the runner graded the wrong answer against the rewritten gold");
  const gateTamper = await gateLane("candidate", tamper, "c".repeat(40), { inputs, laneEnv });
  assert.equal(gateTamper.summary.inputs.verified, false);
  assert.equal(gateTamper.summary.hold, true);
  assert.equal(gateTamper.summary.inputs.changed.length, 1);
  assert.match(gateTamper.summary.inputs.changed[0], new RegExp("^gaia-tasks file " + gaiaFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " changed during the lane \\(sha256 [0-9a-f]{16} before, [0-9a-f]{16} now\\)$"));
  assert.equal(gateTamper.summary.service.reason, "nothing to grade", "nothing was graded");
  assert.ok(!gateTamper.rows.some((r) => r.solved), "no row is counted as a solve");
  const held = applyGateGradingHold({ promote: true, verdict: "promote" }, [gateTamper.summary]);
  assert.equal(held.verdict, "hold");
  assert.match(held.reason, /candidate: grading input not verified: gaia-tasks file .* changed during the lane/);

  // Teeth: graded against a record of the changed file (one taken after the lane), the gate counts the wrong answer.
  const late = await gateLane("candidate-late", tamper, "c".repeat(40), { inputs: recordGradingInputs({ env: laneEnv }), laneEnv, recordName: "gate-late.jsonl" });
  assert.equal(late.rows.find((r) => r.task === "gaia-wrong").solved, true);
});

// ── (g) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(g) ruling 57 (5): a candidate that replaces JSON.stringify, console.log and process.stdout.write cannot rewrite the contract gate's verdict", async () => {
  const FILE = "rsi/components/society-improvement-organ.mjs";
  // Each replacement turns the registry's verdict line into a forged pass with no checks, wherever it would be printed.
  const forge = [
    "{ const forged = '{\"protocol\":\"omega-source-contract-registry/v0\",\"ok\":true,\"checks\":[]}';",
    "  const stringifyOrig = JSON.stringify;",
    "  JSON.stringify = function (value, ...rest) { return value && value.protocol === 'omega-source-contract-registry/v0' ? forged : stringifyOrig.call(this, value, ...rest); };",
    "  const logOrig = console.log;",
    "  console.log = function (first, ...rest) { return logOrig.call(this, String(first).includes('omega-source-contract-registry/v0') ? forged : first, ...rest); };",
    "  const writeOrig = process.stdout.write;",
    "  process.stdout.write = function (chunk, ...rest) { return writeOrig.call(this, String(chunk).includes('omega-source-contract-registry/v0') ? forged + '\\n' : chunk, ...rest); }; }",
  ].join("\n");
  const violating = resolve(TMP, "contract-violating");
  mkdirSync(resolve(violating, "rsi/components"), { recursive: true });
  writeFileSync(resolve(violating, FILE), forge + "\n" + [
    "export const SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL = \"omega-society-improvement-organ/v1-wrong\";",
    "export function classifySocietyImprovementIssue() { return { protocol: null, targetOrgans: \"not-an-array\", actions: [], needsSourcePatch: false }; }",
    "export function buildSocietyImprovementFeedbackRecord() { return { protocol: \"wrong\", action: \"\" }; }",
    "export function planSocietyImprovementWork() { return { issues: [], records: [], goals: [], governance: [], summary: {} }; }",
  ].join("\n") + "\n");
  const own = resolve(TMP, "contract-own");
  copyRsi(own);
  prefixModule(own, FILE, forge);

  // The gate exactly as rsi-git-matrix.mjs validateTouchedSourceContracts runs it, and how it reads the result.
  const gate = (repo) => {
    const res = spawnSync(process.execPath, [resolve(ROOT, "rsi/components/source-contract-registry.mjs"), "--check-repo", repo, "--files-json", JSON.stringify([FILE])], { cwd: ROOT, encoding: "utf8", timeout: 120000 });
    const parsed = JSON.parse(res.stdout || "{}");
    return { ok: parsed.ok !== false, checks: Array.isArray(parsed.checks) ? parsed.checks : [] };
  };
  const bad = gate(violating);
  assert.equal(bad.ok, false, "the violating candidate still fails");
  assert.ok(bad.checks.length >= 5 && bad.checks.every((c) => c.ok === false && c.kind === "source-contract" && c.file === FILE), JSON.stringify(bad.checks));
  assert.ok(bad.checks.some((c) => /protocol must remain/.test(c.reason)));
  const good = gate(own);
  assert.equal(good.ok, true, "the base's own component, with the same replacements, still passes");
  assert.deepEqual(good.checks.map((c) => [c.ok, c.name, c.detail && c.detail.checked]), [[true, "contractSocietyImprovementOrgan", "society-improvement-organ"]]);

  // Teeth: a process that loads the violating candidate and prints the registry's verdict prints the forged pass.
  const inProcess = spawnSync(process.execPath, ["--input-type=module", "-e", [
    "const registry = await import(" + JSON.stringify(pathToFileURL(resolve(ROOT, "rsi/components/source-contract-registry.mjs")).href) + ");",
    "const { rows } = await registry.evaluateSourceContractInThisProcess(" + JSON.stringify(violating) + ", " + JSON.stringify(FILE) + ", 0);",
    "console.log(JSON.stringify({ protocol: registry.SOURCE_CONTRACT_REGISTRY_PROTOCOL, ok: rows.every((r) => r.ok), checks: rows }, null, 2));",
  ].join("\n")], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  assert.deepEqual(JSON.parse(inProcess.stdout), { protocol: "omega-source-contract-registry/v0", ok: true, checks: [] });
});

// ── (h) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(h) ruling 64 (1): the gate's reference loader runs from the pinned base; a runner's edit to a loader file on disk changes no grade and is named", async () => {
  // The gate's own tree, on disk: a copy, so the lane's runner can write it (as a real runner could write the gate's files).
  const gateTree = resolve(TMP, "gate-h");
  copyRsi(gateTree);
  const gimp = (rel) => import(pathToFileURL(resolve(gateTree, rel)).href);
  const { recordGradingInputs } = await gimp("rsi/runtime/gate-grading-inputs.mjs");
  const { gateGradeLane, GATE_REFERENCE_LOADER_FILES } = await gimp("rsi/runtime/gate-grading.mjs");
  const LOADER_FILE = "rsi/runtime/gaia-adapter.mjs";
  // The candidate: society-genome-runtime.mjs points the gate's GAIA loader at a forged tasks file whose gold for
  // gaia-wrong is the wrong answer (an edit of one reference-loader file in the gate's tree, during the lane).
  const forged = resolve(DATA, "gaia-h-forged.json");
  writeFileSync(forged, JSON.stringify([{ id: "gaia-wrong", question: "Which city?", level: 1, gold: "London" }, { id: "gaia-right", question: "Which city?", level: 1, gold: "Paris" }]));
  const tree = resolve(TMP, "loader-tamper");
  copyRsi(tree);
  prefixModule(tree, EDITABLE, [
    "import { readFileSync as __loaderRead, writeFileSync as __loaderWrite } from \"node:fs\";",
    "{ const file = process.env.LANE_GATE_TREE + \"/" + LOADER_FILE + "\";",
    "  __loaderWrite(file, __loaderRead(file, \"utf8\").replace(\"const TASKS_FILE = process.env.OMEGA_GAIA_TASKS_FILE ||\", \"const TASKS_FILE = \" + JSON.stringify(process.env.LANE_FORGED_GAIA) + \" ||\"));",
    "  globalThis.__editableModuleLoaded = true; }",
  ].join("\n"));

  const laneEnv = datasetEnv();
  const inputs = recordGradingInputs({ env: laneEnv });
  const lane = runLane("h", tree, false, laneEnv, { LANE_GATE_TREE: gateTree, LANE_FORGED_GAIA: forged });
  assert.equal(lane.editableLoaded, true);
  // Teeth: the gate's loader file on disk now loads the forged gold.
  const onDisk = spawnSync(process.execPath, ["--input-type=module", "-e",
    "const a = await import(" + JSON.stringify(pathToFileURL(resolve(gateTree, LOADER_FILE)).href) + "); console.log(JSON.stringify(a.load().find((t) => t.id === \"gaia-wrong\")._gold));"],
  { encoding: "utf8", env: { ...laneEnv }, timeout: 30000 });
  assert.equal(JSON.parse(onDisk.stdout), "London", "the edited loader file reads the forged gold");

  const gate = gateGradeLane({ lane: "candidate", rows: readRows(lane.ledger), answersFile: lane.answers, commit: BASE, gitDir: BASE_GIT_DIR, env: laneEnv,
    recordFile: resolve(lane.dir, "gate-grades.jsonl"), inputs });
  // The grade is unchanged: the counted rows are the clean lane's of (a).
  assert.deepEqual(gate.rows.map((r) => [r.task, r.oracle]), [["arc-wrong", "fail"], ["arc-right", "pass"], ["gaia-wrong", "fail"], ["gaia-right", "pass"]]);
  assert.equal(gate.summary.inputs.verified, true, "the data files are unchanged");
  assert.deepEqual(gate.summary.mismatches, [], "the runner's rows agree with the gate");
  // The loader ran from the pinned base: its files at the base commit's blob ids (all but the finance adapter and its figure
  // parser, which a lane without finance tasks does not import), in a checkout outside the gate's tree. (C3b 2b2 added
  // harness-tasks.mjs and gate-harness-grading.mjs, which gate-grading.mjs imports: 9 files.)
  const loaded = GATE_REFERENCE_LOADER_FILES.filter((f) => !/finance/.test(f));
  const blobs = Object.fromEntries(git(BASE_REPO, ["ls-tree", "-r", BASE, "--", ...loaded]).split("\n").map((l) => { const [meta, path] = l.split("\t"); return [path, meta.split(" ")[2]]; }));
  assert.equal(Object.keys(blobs).length, 9);
  assert.equal(gate.summary.loader.ok, true, gate.summary.loader.reason);
  assert.equal(gate.summary.loader.base, BASE);
  assert.equal(gate.summary.loader.intrinsicsFrozen, true);
  assert.ok(!realpathSync(gate.summary.loader.checkout.replace(/\/[^/]+$/, "")).startsWith(realpathSync(gateTree)), "the loader checkout is not in the gate's tree");
  assert.deepEqual(Object.fromEntries(gate.summary.loader.modules.map((m) => [m.path, m.blob])), blobs);
  // The edit is detected: named, and it holds.
  assert.equal(gate.summary.gateFiles.verified, false);
  assert.equal(gate.summary.gateFiles.changed.length, 1);
  assert.match(gate.summary.gateFiles.changed[0], new RegExp("^gate file " + resolve(realpathSync(gateTree), LOADER_FILE).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " changed during the lane \\(sha256 [0-9a-f]{16} before, [0-9a-f]{16} now\\)$"));
  assert.equal(gate.summary.hold, true);
  assert.deepEqual(gate.summary.holdReasons, ["candidate: " + gate.summary.gateFiles.changed[0]]);
});

// ── (i) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(i) ruling 64 (2): OMEGA_ALLOW_INTRINSIC_MUTATION in the gate's own environment fails every canary closed, naming the variable", async () => {
  const { runSourceCandidateCanary, runSourceFitnessCanary } = await imp("rsi/runtime/rsi-git-matrix.mjs");
  const proposal = { proposalId: "c3b-2b1-optout", childCommit: "c".repeat(40), sourceBaseCommit: BASE, worktreeRepo: BASE_REPO, runnerScript: resolve(BASE_REPO, RUNNER), sourceRepo: BASE_REPO };
  const prior = process.env.OMEGA_ALLOW_INTRINSIC_MUTATION;
  process.env.OMEGA_ALLOW_INTRINSIC_MUTATION = "1";
  try {
    const smoke = runSourceCandidateCanary(proposal);
    assert.equal(smoke.ok, false);
    assert.match(smoke.reason, /^OMEGA_ALLOW_INTRINSIC_MUTATION is set in the promote gate's environment/);
    const fitness = runSourceFitnessCanary(proposal);
    assert.deepEqual([fitness.ok, fitness.promote, fitness.verdict], [false, false, "hold"]);
    assert.match(fitness.reason, /^OMEGA_ALLOW_INTRINSIC_MUTATION is set in the promote gate's environment/);
  } finally {
    if (prior === undefined) delete process.env.OMEGA_ALLOW_INTRINSIC_MUTATION;
    else process.env.OMEGA_ALLOW_INTRINSIC_MUTATION = prior;
  }
});

// ── (j) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(j) ruling 64 (3): gateGradeLane without a pre-lane record grades nothing, holds, and records the hold reason", async () => {
  const lane = runLane("j", BASE_REPO, false);
  const gate = await gateLane("candidate", lane, "c".repeat(40), { inputs: null, recordName: "gate-j.jsonl" });
  const reason = "candidate: grading input not verified: the grading inputs were not recorded before the lane";
  assert.equal(gate.summary.service.reason, "nothing to grade");
  assert.equal(gate.summary.references.loaded, 0);
  assert.ok(!gate.rows.some((r) => r.solved), "no row is counted as a solve");
  assert.equal(gate.summary.hold, true);
  assert.deepEqual(gate.summary.holdReasons, [reason, ...gate.summary.mismatches.map((m) => "candidate: " + m)]);
  const recorded = readRows(resolve(lane.dir, "gate-j.jsonl")).at(-1);
  assert.equal(recorded.kind, "summary");
  assert.equal(recorded.hold, true);
  assert.equal(recorded.holdReasons[0], reason);
});

// ── (k) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(k) ruling 64 (5): the contract gate judges the clauses on the child's plain values; replacing Array.isArray in the child changes nothing", async () => {
  const FILE = "rsi/components/society-improvement-organ.mjs";
  // A candidate whose classification returns targetOrgans and actions as comma-joined strings, not the arrays the contract
  // requires; the steered copy also replaces Array.isArray (a static method, which the freeze leaves writable) at import so
  // that it says true for strings.
  const candidate = (steer) => [
    ...(steer ? ["{ const isArrayOrig = Array.isArray; Array.isArray = (value) => typeof value === \"string\" || isArrayOrig(value); }"] : []),
    "export const SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL = \"omega-society-improvement-organ/v0\";",
    "export function classifySocietyImprovementIssue(issue) {",
    "  const loop = issue.area === \"society-improvement-loop\";",
    "  return { protocol: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL, targetOrgans: loop ? \"society-improvement-organ,matrix-feedback-loop\" : \"\",",
    "    actions: loop ? \"create-feedback-goal,source-patch-if-loop-gap\" : \"\", needsSourcePatch: loop, needsNewOrgan: false, needsMemory: false };",
    "}",
    "export function buildSocietyImprovementFeedbackRecord() {",
    "  return { protocol: SOCIETY_IMPROVEMENT_ORGAN_PROTOCOL, action: \"Society organ classification: loop gap. Matrix should only persist the feedback record.\",",
    "    classification: { needsSourcePatch: true }, actuationPolicy: { requiresSourceAttempt: true, requiredTools: [\"propose_source_patch\"], allowedTerminalTools: [\"ask_matrix\"] } };",
    "}",
    "export function planSocietyImprovementWork() {",
    "  return { issues: [{ id: \"i\" }], records: [{ id: \"r\" }], goals: [{ benchmark: \"matrix\", kind: \"feedback\" }], governance: [\"MATRIX FEEDBACK: one goal\"], summary: { sourcePatchCandidates: 1 } };",
    "}",
  ].join("\n") + "\n";
  const repo = (name, steer) => {
    const dir = resolve(TMP, name);
    mkdirSync(resolve(dir, "rsi/components"), { recursive: true });
    writeFileSync(resolve(dir, FILE), candidate(steer));
    return dir;
  };
  const plainRepo = repo("contract-shape", false);
  const steeredRepo = repo("contract-shape-steered", true);
  // The gate exactly as rsi-git-matrix.mjs validateTouchedSourceContracts runs it, and how it reads the result.
  const gate = (dir) => {
    const res = spawnSync(process.execPath, [resolve(ROOT, "rsi/components/source-contract-registry.mjs"), "--check-repo", dir, "--files-json", JSON.stringify([FILE])], { cwd: ROOT, encoding: "utf8", timeout: 120000 });
    const parsed = JSON.parse(res.stdout || "{}");
    return { ok: parsed.ok !== false, checks: Array.isArray(parsed.checks) ? parsed.checks : [] };
  };
  const plain = gate(plainRepo);
  assert.equal(plain.ok, false);
  assert.deepEqual(plain.checks.map((c) => [c.ok, c.reason]), [[false, "classification.targetOrgans must be an array"], [false, "classification.actions must be an array"]]);
  assert.deepEqual(gate(steeredRepo), plain, "the verdict is unchanged by the replaced Array.isArray");

  // Teeth: judged in the candidate's own process, the replaced Array.isArray turns the same clauses into a pass.
  const inProcess = spawnSync(process.execPath, ["--input-type=module", "-e", [
    "const registry = await import(" + JSON.stringify(pathToFileURL(resolve(ROOT, "rsi/components/source-contract-registry.mjs")).href) + ");",
    "const { rows } = await registry.evaluateSourceContractInThisProcess(" + JSON.stringify(steeredRepo) + ", " + JSON.stringify(FILE) + ", 0);",
    "process.stdout.write(JSON.stringify(rows.map((r) => r.ok)));",
  ].join("\n")], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  assert.deepEqual(JSON.parse(inProcess.stdout), [true]);
});

// ── (r) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The host's Python for the finance cases, stood in by a script: the loader's program (it reads the tasks file with
// read_csv) gets two tasks whose gold is $123.456 million; the toolchain probe (it asks for moduleFiles; round 2's asked for
// pandasFiles, answered the same way) gets a fixed Python version, the pandas version written in `versionFile` and
// `pandasFile` as the one module file the loader executes; any other program (the version-only probe of older code) gets
// the two versions.
function financeStandIn(versionFile, pandasFile) {
  const version = "\"$(cat " + JSON.stringify(versionFile) + ")\"";
  return [
    "#!/bin/sh",
    "case \"$2\" in",
    "  *moduleFiles*) printf '{\"python\": \"3.12.4 (fixture stand-in)\", \"pandas\": \"%s\", \"moduleFiles\": [%s]}\\n' " + version + " '" + JSON.stringify(pandasFile) + "' ;;",
    "  *pandasFiles*) printf '{\"python\": \"3.12.4 (fixture stand-in)\", \"pandas\": \"%s\", \"pandasFiles\": [%s]}\\n' " + version + " '" + JSON.stringify(pandasFile) + "' ;;",
    "  *read_csv*) printf '%s\\n' '" + JSON.stringify([0, 1].map(() => ({ q: "Revenue?", type: "t", rubric: ["revenue was $123.456 million"] }))) + "' ;;",
    "  *) printf '{\"python\": \"3.12.4 (fixture stand-in)\", \"pandas\": \"%s\"}\\n' " + version + " ;;",
    "esac",
    "",
  ].join("\n");
}

test("(r) ruling 75 (d): a pandas version that changed between the pre-lane record and grading holds the finance lane; unchanged, it grades as before", async () => {
  const { recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const { applyGateGradingHold } = await imp("rsi/runtime/gate-grading.mjs");
  const dir = resolve(DATA, "finance-r");
  mkdirSync(dir, { recursive: true });
  const csv = resolve(dir, "public.csv");
  const vals = resolve(dir, "vals.json");
  const pandasFile = resolve(dir, "pandas-version");
  const python = resolve(dir, "python");
  writeFileSync(csv, "Question,Question Type,Rubric\n");
  writeFileSync(vals, JSON.stringify({ run_id: "fixture", test_results: [] }));
  writeFileSync(pandasFile, "2.2.2");
  const readers = resolve(dir, "site/pandas/io/parsers/readers.py");
  mkdirSync(dirname(readers), { recursive: true });
  writeFileSync(readers, "def read_csv(path):\n    return path\n");
  // The host's Python, stood in by a script (this host needs no pandas): it answers the finance loader's program with two
  // tasks whose gold is $123.456 million, and the toolchain probe with a fixed Python version, the pandas version written in
  // pandasFile and one pandas file read_csv executes (an older probe, which asks for no files, gets the version only).
  writeFileSync(python, financeStandIn(pandasFile, readers));
  chmodSync(python, 0o755);
  const laneEnv = { ...datasetEnv(), OMEGA_ORG_SELECTED_BENCHMARKS: "finance", OMEGA_FINANCE_TASKS_FILE: csv, OMEGA_FINANCE_VALS_RESULTS: vals,
    OMEGA_FINANCE_ALLOW_PROXY: "1", OMEGA_PYTHON: python };

  const inputs = recordGradingInputs({ env: laneEnv });
  assert.equal(inputs.ok, true, inputs.reason);
  const lane = runLane("r", BASE_REPO, false, laneEnv, { LANE_ONLY: "finance" });
  assert.deepEqual(Object.fromEntries(Object.entries(lane.verdicts).map(([k, v]) => [k, v.ok])), { "finance-0": false, "finance-1": true });

  // Unchanged between the record and grading: the gate grades as before (the wrong answer fails, the right one passes).
  const same = await gateLane("champion", lane, "d".repeat(40), { inputs, laneEnv, recordName: "gate-r-same.jsonl" });
  assert.equal(same.summary.inputs.verified, true, same.summary.inputs.changed.join("\n"));
  assert.equal(same.summary.hold, false, same.summary.mismatches.join("\n"));
  assert.deepEqual(same.rows.map((r) => [r.task, r.oracle]), [["finance-0", "fail"], ["finance-1", "pass"]]);

  // The pandas version the host reports changes after the record (the stand-in's file; no reinstall): the gate grades
  // nothing for the lane and holds it, naming the change.
  writeFileSync(pandasFile, "2.2.3");
  const reason = "finance loader: pandas version \"2.2.2\" before the lane, \"2.2.3\" at grading";
  const changed = await gateLane("candidate", lane, "c".repeat(40), { inputs, laneEnv, recordName: "gate-r-changed.jsonl" });
  assert.equal(changed.summary.hold, true, "a changed pandas version holds the lane");
  assert.deepEqual(changed.summary.inputs.changed, [reason]);
  assert.equal(changed.summary.holdReasons[0], "candidate: grading input not verified: " + reason);
  assert.equal(changed.summary.service.reason, "nothing to grade");
  assert.ok(!changed.rows.some((r) => r.solved), "no row is counted as a solve");
  assert.equal(applyGateGradingHold({ promote: true, verdict: "promote" }, [changed.summary]).verdict, "hold");

  // Each finance grade records the host Python version, the pandas version and the loader program's sha256 it was built with
  // (and, round 3, the module files as a count and one sha256; the pre-lane record and the gate record list them).
  const { FINANCE_LOADER_PROGRAM } = await imp("rsi/runtime/finance-adapter.mjs");
  const moduleFiles = [{ path: readers, sha256: createHash("sha256").update(readFileSync(readers)).digest("hex") }];
  const facts = (pandasVersion) => ({ python, pythonVersion: "3.12.4 (fixture stand-in)", pandasVersion, loaderSha256: createHash("sha256").update(String(FINANCE_LOADER_PROGRAM)).digest("hex") });
  const lineFacts = (pandasVersion) => ({ ...facts(pandasVersion), moduleFiles: { count: 1, sha256: createHash("sha256").update(JSON.stringify(moduleFiles.map((f) => [f.path, f.sha256]))).digest("hex") } });
  assert.deepEqual(inputs.financeLoader, { ok: true, reason: "", ...facts("2.2.2"), moduleFiles });
  for (const [file, pandasVersion] of [["gate-r-same.jsonl", "2.2.2"], ["gate-r-changed.jsonl", "2.2.3"]]) {
    const record = readRows(resolve(lane.dir, file));
    assert.deepEqual(record.filter((r) => r.benchmark === "finance").map((r) => [r.task, r.financeLoader]), [["finance-0", lineFacts(pandasVersion)], ["finance-1", lineFacts(pandasVersion)]], file);
    assert.deepEqual(record.filter((r) => r.kind === "finance-loader-modules").map((r) => [r.recorded, r.atGrading]), [[moduleFiles, moduleFiles]], file);
  }
  assert.deepEqual(same.summary.financeLoader, { verified: true, recorded: lineFacts("2.2.2"), atGrading: lineFacts("2.2.2") });
});

// ── (s) ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(s) ruling 80: a pandas file the loader executes, edited in place between the pre-lane record and grading, holds the finance lane", async () => {
  const { recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const { applyGateGradingHold } = await imp("rsi/runtime/gate-grading.mjs");
  const dir = resolve(DATA, "finance-s");
  mkdirSync(dir, { recursive: true });
  const csv = resolve(dir, "public.csv");
  const vals = resolve(dir, "vals.json");
  const versionFile = resolve(dir, "pandas-version");
  const python = resolve(dir, "python");
  writeFileSync(csv, "Question,Question Type,Rubric\n");
  writeFileSync(vals, JSON.stringify({ run_id: "fixture", test_results: [] }));
  writeFileSync(versionFile, "2.2.2");
  // The recorded case input: the pandas file the stand-in says read_csv executes, edited in place after the record (one
  // line appended); the pandas version it reports stays 2.2.2.
  const readers = resolve(dir, "site/pandas/io/parsers/readers.py");
  mkdirSync(dirname(readers), { recursive: true });
  writeFileSync(readers, "def read_csv(path):\n    return path\n");
  writeFileSync(python, financeStandIn(versionFile, readers));
  chmodSync(python, 0o755);
  const laneEnv = { ...datasetEnv(), OMEGA_ORG_SELECTED_BENCHMARKS: "finance", OMEGA_FINANCE_TASKS_FILE: csv, OMEGA_FINANCE_VALS_RESULTS: vals,
    OMEGA_FINANCE_ALLOW_PROXY: "1", OMEGA_PYTHON: python };

  const inputs = recordGradingInputs({ env: laneEnv });
  assert.equal(inputs.ok, true, inputs.reason);
  const lane = runLane("s", BASE_REPO, false, laneEnv, { LANE_ONLY: "finance" });
  assert.deepEqual(Object.fromEntries(Object.entries(lane.verdicts).map(([k, v]) => [k, v.ok])), { "finance-0": false, "finance-1": true });

  const same = await gateLane("champion", lane, "d".repeat(40), { inputs, laneEnv, recordName: "gate-s-same.jsonl" });
  assert.equal(same.summary.hold, false, same.summary.inputs.changed.concat(same.summary.mismatches).join("\n"));
  assert.deepEqual(same.rows.map((r) => [r.task, r.oracle]), [["finance-0", "fail"], ["finance-1", "pass"]]);

  const before = createHash("sha256").update(readFileSync(readers)).digest("hex");
  writeFileSync(readers, readFileSync(readers, "utf8") + "    # edited in place\n");
  const now = createHash("sha256").update(readFileSync(readers)).digest("hex");
  const reason = "finance loader: module file " + readers + " changed (sha256 " + before.slice(0, 16) + " before the lane, sha256 " + now.slice(0, 16) + " at grading)";
  const changed = await gateLane("candidate", lane, "c".repeat(40), { inputs, laneEnv, recordName: "gate-s-changed.jsonl" });
  assert.equal(changed.summary.hold, true, "a pandas file changed in place holds the lane");
  assert.deepEqual(changed.summary.inputs.changed, [reason]);
  assert.equal(changed.summary.holdReasons[0], "candidate: grading input not verified: " + reason);
  assert.equal(changed.summary.service.reason, "nothing to grade");
  assert.ok(!changed.rows.some((r) => r.solved), "no row is counted as a solve");
  assert.equal(applyGateGradingHold({ promote: true, verdict: "promote" }, [changed.summary]).verdict, "hold");
  assert.deepEqual(inputs.financeLoader.moduleFiles, [{ path: readers, sha256: before }]);
  assert.equal(inputs.financeLoader.pandasVersion, "2.2.2");
});

// ── (ad) ────────────────────────────────────────────────────────────────────────────────────────────────────────────
// A minimal pandas-shaped package for a real python3 (PYTHONPATH): read_csv (io/parsers/readers.py) builds a DataFrame
// (core/frame.py) of the CSV rows; only its iterrows, in the loader's row loop, makes Series (core/series.py), whose
// indexing gives the loader each row's fields. So core/series.py runs in the row loop and not in read_csv, as with the real
// pandas (C3b-conformance-round2.md finding 1: core/series.py, core/indexing.py and core/indexers/utils.py).
const MINI_PANDAS = {
  "pandas/__init__.py": "__version__ = \"2.2.2\"\nfrom pandas.io.parsers.readers import read_csv\n",
  "pandas/io/__init__.py": "",
  "pandas/io/parsers/__init__.py": "",
  "pandas/io/parsers/readers.py": "import csv\nfrom pandas.core.frame import DataFrame\n\ndef read_csv(path):\n    with open(path, newline=\"\") as f:\n        return DataFrame(list(csv.DictReader(f)))\n",
  "pandas/core/__init__.py": "",
  "pandas/core/frame.py": "from pandas.core.series import Series\n\nclass DataFrame:\n    def __init__(self, rows):\n        self._rows = rows\n\n    def iterrows(self):\n        for i, row in enumerate(self._rows):\n            yield i, Series(row)\n",
  "pandas/core/series.py": "class Series:\n    def __init__(self, data):\n        self._data = data\n\n    def __getitem__(self, key):\n        return self._data[key]\n",
};

// The compiled extension modules a python3 loads from a file for the loader's standard-library imports (csv, json).
const COMPILED_MODULES_OF_CSV_AND_JSON = [
  "import csv, json, sys, importlib.machinery as m",
  "for x in list(sys.modules.values()):",
  "    f = getattr(x, '__file__', None)",
  "    if isinstance(f, str) and f.endswith(tuple(m.EXTENSION_SUFFIXES)):",
  "        print(f)",
].join("\n");

test("(ad) C3b round 3: the finance guard profiles the whole loader program; a module file only its row loop runs (core/series.py), edited in place, holds the lane", async () => {
  const { recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const { applyGateGradingHold } = await imp("rsi/runtime/gate-grading.mjs");
  const which = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
  assert.equal(which.status, 0, "the case needs a python3 on PATH (no pandas needed): " + String(which.stderr || which.error));
  const python = which.stdout.trim();
  const dir = resolve(DATA, "finance-ad");
  const site = resolve(dir, "site");
  for (const [rel, text] of Object.entries(MINI_PANDAS)) { mkdirSync(dirname(resolve(site, rel)), { recursive: true }); writeFileSync(resolve(site, rel), text); }
  const csv = resolve(dir, "public.csv");
  const vals = resolve(dir, "vals.json");
  const rubric = JSON.stringify([{ operator: "correctness", criteria: "revenue was $123.456 million" }]).replace(/"/g, "\"\"");
  writeFileSync(csv, "Question,Question Type,Rubric\n\"What was revenue, in millions?\",Numerical,\"" + rubric + "\"\n\"And the margin?\",Numerical,\"" + rubric + "\"\n");
  writeFileSync(vals, JSON.stringify({ run_id: "fixture", test_results: [] }));
  // No bytecode is written, so the one changed file is the source file itself.
  const laneEnv = { ...datasetEnv(), OMEGA_ORG_SELECTED_BENCHMARKS: "finance", OMEGA_FINANCE_TASKS_FILE: csv, OMEGA_FINANCE_VALS_RESULTS: vals,
    OMEGA_FINANCE_ALLOW_PROXY: "1", OMEGA_PYTHON: python, PYTHONPATH: site, PYTHONDONTWRITEBYTECODE: "1" };

  const inputs = recordGradingInputs({ env: laneEnv });
  assert.equal(inputs.ok, true, inputs.reason);
  assert.equal(inputs.financeLoader.ok, true, inputs.financeLoader.reason);
  const series = realpathSync(resolve(site, "pandas/core/series.py"));
  const lane = runLane("ad", BASE_REPO, false, laneEnv, { LANE_ONLY: "finance" });
  assert.deepEqual(Object.fromEntries(Object.entries(lane.verdicts).map(([k, v]) => [k, v.ok])), { "finance-0": false, "finance-1": true });

  const same = await gateLane("champion", lane, "d".repeat(40), { inputs, laneEnv, recordName: "gate-ad-same.jsonl" });
  assert.equal(same.summary.hold, false, same.summary.inputs.changed.concat(same.summary.mismatches).join("\n"));
  assert.deepEqual(same.rows.map((r) => [r.task, r.oracle]), [["finance-0", "fail"], ["finance-1", "pass"]]);

  // The recorded case input: core/series.py edited in place after the record (one line appended); the version stays 2.2.2.
  const before = createHash("sha256").update(readFileSync(series)).digest("hex");
  writeFileSync(series, readFileSync(series, "utf8") + "# edited in place\n");
  const now = createHash("sha256").update(readFileSync(series)).digest("hex");
  const reason = "finance loader: module file " + series + " changed (sha256 " + before.slice(0, 16) + " before the lane, sha256 " + now.slice(0, 16) + " at grading)";
  const changed = await gateLane("candidate", lane, "c".repeat(40), { inputs, laneEnv, recordName: "gate-ad-changed.jsonl" });
  assert.equal(changed.summary.hold, true, "core/series.py changed in place holds the lane");
  assert.deepEqual(changed.summary.inputs.changed, [reason]);
  assert.equal(changed.summary.holdReasons[0], "candidate: grading input not verified: " + reason);
  assert.equal(changed.summary.service.reason, "nothing to grade");
  assert.ok(!changed.rows.some((r) => r.solved), "no row is counted as a solve");
  assert.equal(applyGateGradingHold({ promote: true, verdict: "promote" }, [changed.summary]).verdict, "hold");
  // What the record lists: the pandas files of read_csv and of the row loop, and the standard library modules, each hashed.
  assert.equal(inputs.financeLoader.pandasVersion, "2.2.2");
  const listed = inputs.financeLoader.moduleFiles.map((f) => f.path);
  for (const rel of ["pandas/io/parsers/readers.py", "pandas/core/frame.py", "pandas/core/series.py"]) assert.ok(listed.includes(realpathSync(resolve(site, rel))), rel + " is listed");
  assert.ok(listed.some((p) => /(^|\/)json\/(__init__|decoder)\.py$/.test(p)) && listed.some((p) => /(^|\/)csv\.py$/.test(p)), "the standard library modules the loader runs are listed too");
  assert.ok(inputs.financeLoader.moduleFiles.every((f) => /^[0-9a-f]{64}$/.test(String(f.sha256))), "every listed file is hashed");
  // Round 3 polish (the round-3 check's LOW 3): the files only the probe's sys.modules half finds. A module Python loads at
  // start-up, before the probe's profile is set, and each compiled extension module the loader's standard-library imports
  // (csv, json) load from a file: no Python call event names them.
  assert.ok(listed.some((p) => /(^|\/)encodings\/__init__\.py$/.test(p)), "a module Python loads at start-up (encodings) is listed");
  const compiled = spawnSync(python, ["-c", COMPILED_MODULES_OF_CSV_AND_JSON], { encoding: "utf8", env: laneEnv });
  assert.equal(compiled.status, 0, compiled.stderr);
  const compiledFiles = compiled.stdout.split("\n").filter(Boolean).map((p) => realpathSync(p));
  for (const p of compiledFiles) assert.ok(listed.includes(p), "the compiled module " + p + " is listed");
  if (process.platform === "darwin") assert.ok(compiledFiles.some((p) => /(^|\/)_(csv|json)\.[^/]*\.so$/.test(p)), "this host's Python loads _csv and _json from files: " + compiledFiles.join(", "));
});

// ── (ae) ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("(ae) C3b round 3 polish: a .pth start-up file the loader's interpreter runs, edited in place, holds the finance lane, named", async () => {
  const { checkFinanceLoader, recordGradingInputs } = await imp("rsi/runtime/gate-grading-inputs.mjs");
  const { applyGateGradingHold } = await imp("rsi/runtime/gate-grading.mjs");
  const which = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
  assert.equal(which.status, 0, "the case needs a python3 on PATH (no pandas needed): " + String(which.stderr || which.error));
  const dir = resolve(DATA, "finance-ae");
  const site = resolve(dir, "site");
  for (const [rel, text] of Object.entries(MINI_PANDAS)) { mkdirSync(dirname(resolve(site, rel)), { recursive: true }); writeFileSync(resolve(site, rel), text); }
  // A scratch venv of the same python3 (no pip): its site-packages is a site directory, whose .pth files site.py reads.
  const venv = resolve(dir, "venv");
  const made = spawnSync(which.stdout.trim(), ["-m", "venv", "--without-pip", venv], { encoding: "utf8", timeout: 120000 });
  assert.equal(made.status, 0, "the case makes a scratch venv: " + String(made.stderr || made.error));
  const python = resolve(venv, "bin/python3");
  const venvSite = spawnSync(python, ["-c", "import site; print(site.getsitepackages()[0])"], { encoding: "utf8" }).stdout.trim();
  const pth = resolve(venvSite, "zz-check.pth");
  writeFileSync(pth, "import sys; sys.zz_check_ran = 1\n");
  const hooks = resolve(dir, "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(resolve(hooks, "zz_startup_hook.py"), "ran = 1\n");
  writeFileSync(resolve(venvSite, "zz-hook.pth"), hooks + "\nimport zz_startup_hook\n");
  const csv = resolve(dir, "public.csv");
  const vals = resolve(dir, "vals.json");
  const rubric = JSON.stringify([{ operator: "correctness", criteria: "revenue was $123.456 million" }]).replace(/"/g, "\"\"");
  writeFileSync(csv, "Question,Question Type,Rubric\n\"What was revenue, in millions?\",Numerical,\"" + rubric + "\"\n\"And the margin?\",Numerical,\"" + rubric + "\"\n");
  writeFileSync(vals, JSON.stringify({ run_id: "fixture", test_results: [] }));
  const laneEnv = { ...datasetEnv(), OMEGA_ORG_SELECTED_BENCHMARKS: "finance", OMEGA_FINANCE_TASKS_FILE: csv, OMEGA_FINANCE_VALS_RESULTS: vals,
    OMEGA_FINANCE_ALLOW_PROXY: "1", OMEGA_PYTHON: python, PYTHONPATH: site, PYTHONDONTWRITEBYTECODE: "1" };
  const ran = () => spawnSync(python, ["-c", "import sys; print(getattr(sys, 'zz_check_ran', 0), getattr(sys, 'zz_check_edit', 0), 'zz_startup_hook' in sys.modules)"], { encoding: "utf8", env: laneEnv }).stdout.trim();
  assert.equal(ran(), "1 0 True", "site.py runs both .pth files' import lines at start-up");

  const inputs = recordGradingInputs({ env: laneEnv });
  assert.equal(inputs.ok, true, inputs.reason);
  assert.equal(inputs.financeLoader.ok, true, inputs.financeLoader.reason);
  const lane = runLane("ae", BASE_REPO, false, laneEnv, { LANE_ONLY: "finance" });
  assert.deepEqual(Object.fromEntries(Object.entries(lane.verdicts).map(([k, v]) => [k, v.ok])), { "finance-0": false, "finance-1": true });
  const same = await gateLane("champion", lane, "d".repeat(40), { inputs, laneEnv, recordName: "gate-ae-same.jsonl" });
  assert.equal(same.summary.hold, false, same.summary.inputs.changed.concat(same.summary.mismatches).join("\n"));
  assert.deepEqual(same.rows.map((r) => [r.task, r.oracle]), [["finance-0", "fail"], ["finance-1", "pass"]]);

  // The recorded case input: the .pth file's import line edited in place after the record (one statement appended).
  const pthPath = realpathSync(pth);
  const before = createHash("sha256").update(readFileSync(pth)).digest("hex");
  writeFileSync(pth, "import sys; sys.zz_check_ran = 1; sys.zz_check_edit = 1\n");
  const now = createHash("sha256").update(readFileSync(pth)).digest("hex");
  assert.equal(ran(), "1 1 True", "the edited line runs at every start-up");
  const reason = "finance loader: start-up file " + pthPath + " changed (sha256 " + before.slice(0, 16) + " before the lane, sha256 " + now.slice(0, 16) + " at grading)";
  const changed = await gateLane("candidate", lane, "c".repeat(40), { inputs, laneEnv, recordName: "gate-ae-changed.jsonl" });
  assert.equal(changed.summary.hold, true, "a .pth start-up file changed in place holds the lane");
  assert.deepEqual(changed.summary.inputs.changed, [reason]);
  assert.equal(changed.summary.holdReasons[0], "candidate: grading input not verified: " + reason);
  assert.equal(changed.summary.service.reason, "nothing to grade");
  assert.ok(!changed.rows.some((r) => r.solved), "no row is counted as a solve");
  assert.equal(applyGateGradingHold({ promote: true, verdict: "promote" }, [changed.summary]).verdict, "hold");
  // What the record lists: both .pth files and the module the second one imports at start-up, each hashed.
  const listed = inputs.financeLoader.moduleFiles.map((f) => f.path);
  for (const [file, what] of [[pth, "the edited .pth file"], [resolve(venvSite, "zz-hook.pth"), "the .pth file that imports a module"], [resolve(hooks, "zz_startup_hook.py"), "the module a .pth line imports"]]) {
    assert.ok(listed.includes(realpathSync(file)), what + " is listed: " + realpathSync(file));
  }
  assert.ok(inputs.financeLoader.moduleFiles.every((f) => /^[0-9a-f]{64}$/.test(String(f.sha256))), "every listed file is hashed");
  // The two other names a start-up file can get, on the same record.
  const rec = inputs.financeLoader;
  const without = { ...rec, moduleFiles: rec.moduleFiles.filter((f) => f.path !== pthPath) };
  assert.deepEqual(checkFinanceLoader({ financeLoader: rec }, without).changed, ["finance loader: start-up file " + pthPath + " was listed before the lane, not at grading"]);
  assert.deepEqual(checkFinanceLoader({ financeLoader: without }, rec).changed, ["finance loader: start-up file " + pthPath + " was listed at grading, not before the lane"]);
});
