// T4-T7: the G1 entry as a command. The start refusals, the static import closure (T5) and the vendored fixture's
// pins run everywhere. The cases against the hand-over fake adapter run the entry and the fake as two cross-piped
// child processes and skip unless OMEGA_G1_FAKE_ADAPTER_DIR names the fake's folder (for example the vendored copy,
// experiments/rsi-g1-entry/fixtures/handover-fake-adapter). Children get a cleared environment (PATH only). The
// in-process cases run main() against a partner that answers with a refusal, nothing or a failed write, or that
// passes requests to the dev stub (every trial answer then comes from a listed dev task file).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ENTRY_FILES_PATH, EXIT, G1_ENTRY_PROTOCOL, RELAY_VARIABLE_PREFIX, entryManifest, main, parseArgs, relayVariableNames } from "./g1-entry.mjs";
import { createDevStubHandle, readDevTask } from "../../experiments/rsi-g1-entry/dev-stub-handle.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEV = (name) => join(ROOT, "experiments/rsi-g1-entry/dev-tasks", name + ".json");
const GREENHOUSE = "dev-greenhouse-rota";
const ORCHARD = "dev-orchard-marker";
const CANAL = "dev-canal-lock-causes";
const GREENHOUSE_RULE = "- Mist the fern trays before noon on every rota day.";
const CANAL_LEVEL_RULE = "- Read the water level twice before each opening.";
// capRound is key 6 of 12 (index 5), right after onCapMidRound (key 5, index 4); null when no cap ended the generation.
const SUMMARY_KEYS = ["generation", "chat", "trial", "capped", "onCapMidRound", "capRound", "refused", "droppedPairs", "droppedPairComparisons", "repeatsSkipped", "repeatsSkippedByKind", "artifactSha256"];
const ON_CAP_VALUES = ["keep-incumbent", "keep-passed-candidate"];
const CAP_ROUND_KEYS = ["round", "proposed", "fullyMeasured", "kept"];
const CAP_KEPT_VALUES = ["candidate", "incumbent"];
const CAUSES = ["timeout_arm", "cap_arm", "infra", "invalid"];
const REPEAT_KINDS = ["incumbent", "sameRound", "earlierRound"];
const NO_REPEATS = { incumbent: 0, sameRound: 0, earlierRound: 0 };
const RECORDED_VALUE_REASON = "recorded-value-outside-contract";
// droppedPairs: a row goes under the side of the trial that produced it, so there are two sides and no "both". The
// key rows counts the rows, on the whole and on each side.
const ROW_SIDES = ["championOnly", "candidateOnly"];
const DROPPED_PAIRS_KEYS = ["rows", ...ROW_SIDES];
const CAUSE_KEYS = ["rows", "timeout_arm", "cap_arm", "infra", "invalid"];
// droppedPairComparisons counts dropped pairs per comparison, and keeps its three keys.
const COMPARISON_KEYS = ["championOnly", "candidateOnly", "both"];
const bucket = (rows, causes = {}) => ({ rows, timeout_arm: 0, cap_arm: 0, infra: 0, invalid: 0, ...causes });
const NO_DROPPED_PAIRS = { rows: 0, championOnly: bucket(0), candidateOnly: bucket(0) };
// G1-SETTINGS prints these whole; only onCapMidRound changes with --on-cap-mid-round.
const FROZEN_SETTINGS = {
  tasksPerBatch: 4, seedsPerTask: 2, seeds: [5, 6, 7, 8], proposers: 2, roundBound: 8, maxEditsPerReply: 3, mergeMaxEdits: 6,
  proposerMaxTokens: 1200, mergeMaxTokens: 1500, maxFailuresShown: 3, transcriptMaxCodePoints: 4000, feedbackMaxCodePoints: 1500,
  stopWhenIncumbentHasNoFailedPair: true, onCapMidRound: "keep-incumbent",
};
const SETTINGS_KEYS = ["protocol", "loop", "surface", "tools", "webSearch", "webFetch", "foraging", "memory", "modelPath", "entrySha256", "omegaRef",
  "generation", "improveIds", "previousArtifactNormalized", "settings"];
const ENTRY = join(ROOT, "rsi/runtime/g1-entry.mjs");
const FIXTURE = join(ROOT, "experiments/rsi-g1-entry/fixtures/handover-fake-adapter");
const SERVE = join(ROOT, "experiments/rsi-g1-entry/serve-handover-fake.py");
const FAKE_DIR = process.env.OMEGA_G1_FAKE_ADAPTER_DIR || "";
const NEEDS_FAKE = FAKE_DIR ? false : "OMEGA_G1_FAKE_ADAPTER_DIR is not set";
const BASE_ENV = { PATH: process.env.PATH ?? "" };
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const codePoints = (text) => Array.from(text).length;

// The hand-over folder, vendored verbatim: four files and their sha256, as the contract lists them.
const FIXTURE_PINS = {
  "README.md": "6c774978163b1be12882b66add3799f4f25b78ab1e8775dfe20b977e0f5210d2",
  "check_no_tau2_content.py": "674647e05e2bccacc75abb58963bcf783c9af6bd997ae2a1f1c8adab43c79083",
  "fake_adapter.py": "3aab4aec95c9bb8d2527063f29c346281b438596b20297ae9af4ba134a7041bd",
  "test_fake_adapter.py": "00545f1265370a47b24757082e4add46968b38ad9b326c63088f4a9f45f5af6e",
};
// The shipped paired no-regression rule, imported unchanged: the file must be byte-identical to the measured base.
const POPULATION_SELECTION_SHA256 = "397ca6005cce2ae1a22ad20a927bfda87dcf656b6aec890d5d8b52d902603ea3";
const ALLOWED_BUILTINS = ["node:crypto", "node:fs", "node:path", "node:readline", "node:url"];
const FORBIDDEN_BUILTINS = /^node:(?:net|http|https|http2|tls|dns|dgram|child_process|worker_threads|cluster|inspector|vm)$/;

function workDir() {
  return realpathSync(mkdtempSync(join(tmpdir(), "omega-g1-entry-")));
}

function inputs(dir, { taskIds = ["dev-greenhouse-rota"], previous = "", generation = "1" } = {}) {
  const tasks = join(dir, "tasks.json");
  const prev = join(dir, "previous.txt");
  const out = join(dir, "artifact.txt");
  writeFileSync(tasks, JSON.stringify(taskIds));
  writeFileSync(prev, previous);
  return { tasks, prev, out, args: ["--generation", generation, "--tasks-file", tasks, "--previous-artifact", prev, "--artifact-out", out] };
}

function runAlone(args, env = {}) {
  return spawnSync(process.execPath, [ENTRY, ...args], { env: { ...BASE_ENV, ...env }, input: "", encoding: "utf8", timeout: 60000 });
}

function fakeTaskIds() {
  assert.equal(sha256(readFileSync(join(FAKE_DIR, "fake_adapter.py"))), FIXTURE_PINS["fake_adapter.py"], "the fake in OMEGA_G1_FAKE_ADAPTER_DIR is the hand-over file");
  const script = "import importlib.util, json, sys\nspec = importlib.util.spec_from_file_location('fake_adapter', sys.argv[1])\nfake = importlib.util.module_from_spec(spec)\nspec.loader.exec_module(fake)\nprint(json.dumps(list(fake.TASK_IDS)))";
  const run = spawnSync("python3", ["-I", "-B", "-c", script, join(FAKE_DIR, "fake_adapter.py")], { env: BASE_ENV, encoding: "utf8", timeout: 60000 });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

// Starts the fake (or the wrapper) and the entry, stdout of each piped into stdin of the other.
function runWithFake({ entryArgs, fakeArgv, entryEnv = {}, nodeFlags = [] }) {
  return new Promise((done, fail) => {
    const fake = spawn("python3", fakeArgv, { env: BASE_ENV, stdio: ["pipe", "pipe", "pipe"] });
    const entry = spawn(process.execPath, [...nodeFlags, ENTRY, ...entryArgs], { env: { ...BASE_ENV, ...entryEnv }, stdio: ["pipe", "pipe", "pipe"] });
    let entryOut = "", entryErr = "", fakeErr = "";
    entry.stdout.setEncoding("utf8");
    entry.stderr.setEncoding("utf8");
    fake.stderr.setEncoding("utf8");
    entry.stdout.on("data", (chunk) => { entryOut += chunk; });
    entry.stderr.on("data", (chunk) => { entryErr += chunk; });
    fake.stderr.on("data", (chunk) => { fakeErr += chunk; });
    entry.stdout.pipe(fake.stdin);
    fake.stdout.pipe(entry.stdin);
    entry.stdin.on("error", () => {});
    fake.stdin.on("error", () => {});
    const timer = setTimeout(() => { entry.kill("SIGKILL"); fake.kill("SIGKILL"); fail(new Error("timed out\n" + entryErr + "\n" + fakeErr)); }, 180000);
    const codes = {};
    const finish = () => {
      if (!("entry" in codes) || !("fake" in codes)) return;
      clearTimeout(timer);
      const fakeLines = fakeErr.trim().split("\n").filter(Boolean);
      let summary = null;
      try { summary = JSON.parse(fakeLines.at(-1)); } catch { summary = null; }
      done({ entryCode: codes.entry, fakeCode: codes.fake, entryOut, entryErr, fakeErr, summary });
    };
    entry.on("close", (code) => { codes.entry = code; finish(); });
    fake.on("close", (code) => { codes.fake = code; finish(); });
  });
}

const plainFake = () => ["-I", "-B", join(FAKE_DIR, "fake_adapter.py")];
const wrappedFake = (caps, chat) => ["-I", "-B", SERVE, "--dir", FAKE_DIR, "--caps", JSON.stringify(caps), "--chat", chat];

function stderrLines(text, prefix) {
  return text.split("\n").filter((line) => line.startsWith(prefix + " ")).map((line) => JSON.parse(line.slice(prefix.length + 1)));
}

// The exact G1-SUMMARY shape: key order included, every count a non-negative integer.
function checkSummaryShape(summary) {
  const count = (value, name) => assert.ok(Number.isInteger(value) && value >= 0, name + " is a count");
  assert.deepEqual(Object.keys(summary), SUMMARY_KEYS);
  assert.ok(Number.isInteger(summary.generation) && summary.generation >= 1);
  for (const call of ["chat", "trial"]) {
    assert.deepEqual(Object.keys(summary[call]), ["calls", "ids"]);
    assert.equal(summary[call].calls, summary[call].ids.length);
  }
  assert.equal(typeof summary.capped, "boolean");
  assert.ok(ON_CAP_VALUES.includes(summary.onCapMidRound), "onCapMidRound is one of the two values");
  // capRound: an object when a cap ended the generation, null otherwise; the type is the same on every line.
  assert.equal(summary.capRound !== null, summary.capped, "capRound is there exactly when a cap ended the generation");
  if (summary.capRound !== null) {
    assert.equal(typeof summary.capRound, "object");
    assert.deepEqual(Object.keys(summary.capRound), CAP_ROUND_KEYS);
    for (const key of ["round", "proposed", "fullyMeasured"]) count(summary.capRound[key], "capRound." + key);
    assert.ok(CAP_KEPT_VALUES.includes(summary.capRound.kept), "capRound.kept is candidate or incumbent");
    assert.ok(summary.capRound.fullyMeasured <= summary.capRound.proposed, "no more fully measured than produced");
    // A kept candidate was chosen among the fully measured ones, and only keep-passed-candidate keeps one.
    if (summary.capRound.kept === "candidate") {
      assert.ok(summary.capRound.fullyMeasured >= 1, "a kept candidate was fully measured");
      assert.equal(summary.onCapMidRound, "keep-passed-candidate");
    }
  }
  assert.equal(typeof summary.refused, "boolean");
  assert.deepEqual(Object.keys(summary.droppedPairs), DROPPED_PAIRS_KEYS);
  count(summary.droppedPairs.rows, "droppedPairs.rows");
  let rows = 0;
  for (const side of ROW_SIDES) {
    assert.deepEqual(Object.keys(summary.droppedPairs[side]), CAUSE_KEYS, side);
    for (const key of CAUSE_KEYS) count(summary.droppedPairs[side][key], side + "." + key);
    // Each row without a verdict counts once, under one cause: a side's causes add up to its rows.
    assert.equal(summary.droppedPairs[side].rows, CAUSES.reduce((sum, cause) => sum + summary.droppedPairs[side][cause], 0), side + ": one cause per row");
    rows += summary.droppedPairs[side].rows;
  }
  assert.equal(summary.droppedPairs.rows, rows, "the two sides split the rows");
  assert.deepEqual(Object.keys(summary.droppedPairComparisons), COMPARISON_KEYS);
  for (const side of COMPARISON_KEYS) count(summary.droppedPairComparisons[side], "droppedPairComparisons." + side);
  count(summary.repeatsSkipped, "repeatsSkipped");
  assert.deepEqual(Object.keys(summary.repeatsSkippedByKind), REPEAT_KINDS);
  for (const kind of REPEAT_KINDS) count(summary.repeatsSkippedByKind[kind], "repeatsSkippedByKind." + kind);
  assert.equal(summary.repeatsSkipped, REPEAT_KINDS.reduce((sum, kind) => sum + summary.repeatsSkippedByKind[kind], 0), "repeatsSkipped is the sum of the three kinds");
  assert.ok(summary.artifactSha256 === null || /^[0-9a-f]{64}$/.test(summary.artifactSha256));
}

function checkChannelOutput(run, artifactPath) {
  const lines = run.entryOut.split("\n");
  assert.equal(lines.at(-1), "", "stdout ends with a line end");
  const objects = lines.slice(0, -1).map((line) => {
    assert.match(line, /^[\x20-\x7e]+$/);
    const parsed = JSON.parse(line);
    assert.equal(typeof parsed, "object");
    return parsed;
  });
  const end = objects.at(-1);
  assert.equal(end.call, "end");
  assert.equal(end.artifactPath, artifactPath);
  assert.equal(objects.filter((o) => o.call === "end").length, 1);
  assert.deepEqual(objects.map((o) => o.id), objects.map((_, i) => i + 1));
  const summaries = stderrLines(run.entryErr, "G1-SUMMARY");
  assert.equal(summaries.length, 1);
  const summary = summaries[0];
  checkSummaryShape(summary);
  assert.equal(summary.onCapMidRound, stderrLines(run.entryErr, "G1-SETTINGS")[0].settings.onCapMidRound, "G1-SUMMARY repeats the value G1-SETTINGS printed");
  // The loop's stop line has capRound only after a cap; G1-SUMMARY prints the same object, or null.
  const stops = stderrLines(run.entryErr, "G1-LOG").filter((e) => e.event === "stop");
  assert.equal(stops.length, 1);
  assert.equal("capRound" in stops[0], summary.capRound !== null);
  assert.deepEqual(stops[0].capRound ?? null, summary.capRound);
  assert.deepEqual(summary.chat.ids, objects.filter((o) => o.call === "chat").map((o) => o.id));
  assert.deepEqual(summary.trial.ids, objects.filter((o) => o.call === "trial").map((o) => o.id));
  const artifact = readFileSync(artifactPath);
  assert.equal(summary.artifactSha256, sha256(artifact));
  assert.equal(end.sha256, sha256(artifact));
  return { objects, summary, artifact: artifact.toString("utf8") };
}

test("exit codes, prefix and protocol", () => {
  assert.equal(G1_ENTRY_PROTOCOL, "omega-g1-entry/v3");
  assert.deepEqual({ ...EXIT }, { ok: 0, badInput: 2, refused: 3, channel: 4, relayVariable: 5 });
  assert.equal(RELAY_VARIABLE_PREFIX, "OMEGA_MODEL_RELAY_");
  assert.equal(ENTRY_FILES_PATH, "rsi/runtime/g1-entry.files.json");
  assert.deepEqual(relayVariableNames(["PATH", "OMEGA_MODEL_RELAY_PROBE", "OMEGA_MODEL_RELAY", "X_OMEGA_MODEL_RELAY_Y"]), ["OMEGA_MODEL_RELAY_PROBE"]);
});

test("parseArgs takes the agreed arguments only", () => {
  const ok = parseArgs(["--generation", "2", "--tasks-file", "t.json", "--previous-artifact", "p.txt", "--artifact-out", "a.txt", "--omega-ref", "eb92f72286ea2d2f9407ceaa710ecc7519e3172a"]);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.args, { generation: 2, tasksFile: "t.json", previousArtifact: "p.txt", artifactOut: "a.txt", omegaRef: "eb92f72286ea2d2f9407ceaa710ecc7519e3172a", onCapMidRound: "keep-incumbent" });
  assert.equal(parseArgs(["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a"]).args.omegaRef, null);
  for (const value of ["keep-incumbent", "keep-passed-candidate"]) {
    const chosen = parseArgs(["--on-cap-mid-round", value, "--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a"]);
    assert.equal(chosen.ok, true, value);
    assert.equal(chosen.args.onCapMidRound, value);
  }
  for (const value of ["", "keep-best", "KEEP-INCUMBENT", "keep_passed_candidate"]) {
    const refused = parseArgs(["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a", "--on-cap-mid-round", value]);
    assert.equal(refused.ok, false, JSON.stringify(value));
    assert.match(refused.message, /--on-cap-mid-round/);
  }
  for (const bad of [
    ["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a", "--on-cap-mid-round", "keep-incumbent", "--on-cap-mid-round", "keep-incumbent"],
    ["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a", "--on-cap-mid-round"],
    [],
    ["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p"],
    ["--generation", "0", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a"],
    ["--generation", "x", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a"],
    ["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a", "--tasks-file", "u"],
    ["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a", "--model", "m"],
    ["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out"],
    ["--generation=1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a"],
    ["--generation", "1", "--tasks-file", "t", "--previous-artifact", "p", "--artifact-out", "a", "--omega-ref", "has space"],
  ]) {
    assert.equal(parseArgs(bad).ok, false, JSON.stringify(bad));
  }
});

test("the vendored hand-over folder is exactly the four pinned files", () => {
  assert.deepEqual(readdirSync(FIXTURE).sort(), Object.keys(FIXTURE_PINS).sort());
  for (const [name, digest] of Object.entries(FIXTURE_PINS)) assert.equal(sha256(readFileSync(join(FIXTURE, name))), digest, name);
});

// ---- T5: static import closure -------------------------------------------------------------------------------
// The scan reads only real import and export statements, after removing comments. Strings, template literals and
// regular expression literals are copied as they are, so a comment marker inside one of them is not a comment.
// Known limits (none occurs in the entry's files; T5 checks the closure equals the file list, so a missed import of a
// listed file fails it, but a missed import of anything else would not): an import or export ... from statement
// that follows "}" on the same line, a file that starts with a byte order mark, and a regular expression literal that
// the scan takes for a division and that holds "/*", which hides the text up to the next "*/".
const REGEX_MAY_FOLLOW = new Set("(,=:[!&|?{};+-*%<>~^");
const REGEX_MAY_FOLLOW_WORD = /(?:^|[^\w$])(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;
const IMPORT_STATEMENT = /(?:^|;)[ \t]*import\b[\s\w$*{},]*?["']([^"'\n]+)["']/gm;
const EXPORT_FROM_STATEMENT = /(?:^|;)[ \t]*export\b[\s\w$*{},]*?\bfrom\s*["']([^"'\n]+)["']/gm;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"'\n]+)["']\s*[,)]/g;

function stripComments(source) {
  let out = "";
  let last = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = source.indexOf("*/", i + 2);
      const end = close === -1 ? source.length : close + 2;
      out += source.slice(i, end).replace(/[^\n]/g, "");
      i = end;
      continue;
    }
    const regex = ch === "/" && (last === "" || REGEX_MAY_FOLLOW.has(last) || REGEX_MAY_FOLLOW_WORD.test(out.slice(-40).trimEnd()));
    if (ch === "\"" || ch === "'" || ch === "`" || regex) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length) {
        const c = source[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "\n" && ch !== "`") break;
        if (regex) {
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) break;
        } else if (c === ch) break;
        j += 1;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
      last = ch;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) last = ch;
    i += 1;
  }
  return out;
}

function specifiersOf(source) {
  const code = stripComments(source);
  const out = [];
  for (const pattern of [IMPORT_STATEMENT, EXPORT_FROM_STATEMENT, DYNAMIC_IMPORT]) {
    for (const m of code.matchAll(pattern)) out.push(m[1]);
  }
  return out;
}

function importClosure(start, read = (file) => readFileSync(join(ROOT, file), "utf8")) {
  const files = new Set();
  const builtins = new Set();
  const bare = new Set();
  const visit = (file) => {
    if (files.has(file)) return;
    files.add(file);
    for (const spec of specifiersOf(read(file))) {
      if (spec.startsWith("node:")) builtins.add(spec);
      else if (spec.startsWith(".")) visit(relative(ROOT, resolve(ROOT, dirname(file), spec)).split("\\").join("/"));
      else bare.add(spec);
    }
  };
  visit(start);
  return { files: [...files].sort(), builtins: [...builtins].sort(), bare: [...bare] };
}

test("T5: the import closure of the entry is its file list plus five Node built-ins", () => {
  const listed = JSON.parse(readFileSync(join(ROOT, ENTRY_FILES_PATH), "utf8")).files;
  assert.deepEqual(listed, [...listed].sort(), "the list is sorted by path");
  assert.equal(new Set(listed).size, listed.length);
  for (const file of listed) assert.ok(existsSync(join(ROOT, file)), file);
  const closure = importClosure("rsi/runtime/g1-entry.mjs");
  assert.deepEqual([...closure.files, ENTRY_FILES_PATH].sort(), listed);
  assert.deepEqual(closure.builtins, ALLOWED_BUILTINS);
  assert.deepEqual(closure.bare, []);
  for (const spec of closure.builtins) assert.doesNotMatch(spec, FORBIDDEN_BUILTINS);
  for (const file of closure.files) {
    assert.doesNotMatch(file, /tau/i, "no tau-named path");
    assert.doesNotMatch(file, /basic-tools|provider|ha-gemini|openai|rsi-git-matrix|omega-matrix|omega-org|worker-tools|rsi\/index\.mjs/, file);
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(text, /\bfetch\s*\(/, "no fetch call site in " + file);
    assert.doesNotMatch(text, /new\s+WebSocket\s*\(/, "no WebSocket in " + file);
  }
  assert.equal(sha256(readFileSync(join(ROOT, "rsi/components/population-selection.mjs"))), POPULATION_SELECTION_SHA256);
});

test("T5: the import scan reads only real import and export statements, never a comment", () => {
  // Lines 67-70 of rsi/components/population-selection.mjs: a comment that holds "build-from" and, later, an apostrophe.
  const commentShape = [
    "// SICA-style \"build-from\" parent selection over the whole population: keep every genome, but choose",
    "// which to breed/run next by mean, admitting any within the best's confidence lower bound (so a",
    "// near-tie known-good ancestor can be preferred). Returns a ranked list; index 0 = the champion.",
    "export function selectChampion(genomes = [], { z = 1.96, minTrials = 8 } = {}) {",
    "}",
  ].join("\n");
  assert.deepEqual(specifiersOf(commentShape), []);
  const blockShape = [
    "/*",
    " * SICA-style \"build-from\" parent selection, within the best's confidence lower bound.",
    " */",
    "export const champion = 0;",
  ].join("\n");
  assert.deepEqual(specifiersOf(blockShape), []);
  const real = [
    "import { a } from \"./a.mjs\";",
    "import b, { c as d } from './b.mjs';",
    "import * as e from \"node:fs\";",
    "import \"./side-effect.mjs\";",
    "import {",
    "  f,",
    "  g,",
    "} from \"./multi-line.mjs\";",
    "export { h } from \"./re-export.mjs\";",
    "export * from \"./all.mjs\";",
    "const lazy = await import(\"./lazy.mjs\");",
    "const here = import.meta.url;",
  ].join("\n");
  assert.deepEqual(specifiersOf(real).sort(), ["./a.mjs", "./b.mjs", "node:fs", "./side-effect.mjs", "./multi-line.mjs", "./re-export.mjs", "./all.mjs", "./lazy.mjs"].sort());
  // Comment markers inside strings and regular expressions are not comments: were "rsi/*.mjs" read as the start of a
  // comment, the import of ./kept.mjs would be lost.
  const noise = [
    "// import { x } from \"./line-comment.mjs\";",
    "/* import { y } from \"./block-comment.mjs\"; */",
    "/**",
    " * import z from \"./doc-comment.mjs\";",
    " */",
    "const text = \"not // a comment, and the word from 'a quote' is text\";",
    "const glob = \"rsi/*.mjs\";",
    "const quoted = /^([\"'`])([\\s\\S]*)\\1$/;",
    "const slashes = /\\/\\//g;",
    "const said = 'the \"from\" word and the best\\'s';",
    "export const total = 6 / 2;",
    "import { kept } from \"./kept.mjs\"; // from \"./trailing-comment.mjs\"",
    "const end = \"*/\";",
  ].join("\n");
  assert.deepEqual(specifiersOf(noise), ["./kept.mjs"]);
});

test("T5: the closure scan follows relative imports and reports built-ins and bare specifiers", () => {
  const sources = {
    "lab/entry.mjs": "import x from \"pkg\";\nimport { y } from \"./part.mjs\";\nimport \"node:fs\";\nconst later = await import(\"dynamic-pkg\");",
    "lab/part.mjs": "export const y = 1;\nexport * from \"other-pkg\";\nexport { z } from \"../shared/z.mjs\";",
    "shared/z.mjs": "export const z = 2;",
  };
  const closure = importClosure("lab/entry.mjs", (file) => sources[file]);
  assert.deepEqual(closure.files, ["lab/entry.mjs", "lab/part.mjs", "shared/z.mjs"]);
  assert.deepEqual(closure.builtins, ["node:fs"]);
  assert.deepEqual([...closure.bare].sort(), ["dynamic-pkg", "other-pkg", "pkg"]);
});

test("T5: --print-entry-sha256 prints the hash of the sorted '<sha256>  <path>' lines and makes no request", () => {
  const listed = JSON.parse(readFileSync(join(ROOT, ENTRY_FILES_PATH), "utf8")).files;
  const lines = [...listed].sort().map((file) => sha256(readFileSync(join(ROOT, file))) + "  " + file + "\n").join("");
  const expected = sha256(lines);
  assert.equal(entryManifest(ROOT).sha256, expected);
  assert.equal(entryManifest(ROOT).lines, lines);
  const run = spawnSync(process.execPath, [ENTRY, "--print-entry-sha256"], { env: BASE_ENV, input: "", encoding: "utf8", timeout: 60000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, expected + "\n");
});

// ---- start refusals: a non-zero exit before any channel line ------------------------------------------------
test("start refusal: missing, unknown or malformed arguments exit 2 with nothing on stdout", () => {
  const dir = workDir();
  const { args } = inputs(dir);
  for (const bad of [[], args.slice(0, 6), [...args, "--model", "m"], ["--generation", "0", ...args.slice(2)]]) {
    const run = runAlone(bad);
    assert.equal(run.status, EXIT.badInput, JSON.stringify(bad) + run.stderr);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /G1-START-REFUSED /);
  }
});

test("start refusal: unreadable or malformed task lists exit 2", () => {
  const dir = workDir();
  const { args, tasks } = inputs(dir);
  const missing = runAlone(args.map((a) => (a === tasks ? join(dir, "no-such-file.json") : a)));
  assert.equal(missing.status, EXIT.badInput);
  assert.equal(missing.stdout, "");
  for (const content of ["not json", "{}", "[]", "[1]", "[\"\"]", "[\"a\", \"a\"]", "\"a\""]) {
    writeFileSync(tasks, content);
    const run = runAlone(args);
    assert.equal(run.status, EXIT.badInput, content);
    assert.equal(run.stdout, "");
  }
});

test("start refusal: generation 1 needs a 0-byte previous artifact", () => {
  const dir = workDir();
  for (const previous of ["x", " ", "\n"]) {
    const { args } = inputs(dir, { previous });
    const run = runAlone(args);
    assert.equal(run.status, EXIT.badInput, JSON.stringify(previous));
    assert.equal(run.stdout, "");
  }
});

test("start refusal: a later generation's previous artifact must be UTF-8 text of at most 6000 code points", () => {
  for (const previous of [Buffer.from([0x2d, 0x20, 0xff, 0xfe]), "a\u0000b", "x".repeat(6001)]) {
    const dir = workDir();
    const { args } = inputs(dir, { previous, generation: "2" });
    const run = runAlone(args);
    assert.equal(run.status, EXIT.badInput);
    assert.equal(run.stdout, "");
  }
});

test("start refusal: an existing --artifact-out is never overwritten", () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  writeFileSync(out, "keep");
  const run = runAlone(args);
  assert.equal(run.status, EXIT.badInput);
  assert.equal(run.stdout, "");
  assert.equal(readFileSync(out, "utf8"), "keep");
});

test("T7 (alone): a relay variable name in the environment exits 5 before any channel line, and its value is never printed", () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  const value = "probe-value-g1-xyz";
  const run = runAlone(args, { [RELAY_VARIABLE_PREFIX + "PROBE"]: value });
  assert.equal(run.status, EXIT.relayVariable, run.stderr);
  assert.equal(run.stdout, "");
  assert.ok(!run.stderr.includes(value));
  assert.equal(existsSync(out), false);
});

// ---- main() in process, no fake needed ------------------------------------------------------------------------
// The in-process partner answers a request with a refusal, with nothing (the channel closes) or with a failed write,
// or passes it to the dev stub (viaDevStub), whose trial answers come only from listed dev task files. failEnd makes
// the write of the end line fail.
async function runInProcess(args, respond, { failEnd = false } = {}) {
  const queued = [];
  const requests = [];
  let err = "";
  const code = await main({
    argv: args,
    envNames: ["PATH"],
    readLine: async () => (queued.length ? queued.shift() : null),
    writeOut: (line, callback) => {
      const request = JSON.parse(line);
      requests.push(request);
      if (request.call === "end") {
        callback(failEnd ? new Error("closed") : undefined);
        return;
      }
      Promise.resolve(respond(request)).then((answer) => {
        if (answer instanceof Error) {
          callback(answer);
          return;
        }
        if (answer !== undefined) queued.push(JSON.stringify(answer));
        callback();
      });
    },
    writeErr: (text) => { err += text; },
    repoRoot: ROOT,
  });
  return { code, requests, err, summary: stderrLines(err, "G1-SUMMARY")[0], settings: stderrLines(err, "G1-SETTINGS")[0], logs: stderrLines(err, "G1-LOG") };
}

function viaDevStub(handle) {
  return async (request) => {
    if (request.call === "trial") {
      const out = await handle.trial(request.taskId, request.seed, request.block);
      return out.ok ? { id: request.id, ok: true, result: out.result } : { id: request.id, ok: false, error: out.error };
    }
    const out = await handle.chat(request.messages, request.maxTokens);
    return out.ok ? { id: request.id, ok: true, status: out.status, text: out.text } : { id: request.id, ok: false, error: out.error };
  };
}

const devStub = (names, options = {}) => createDevStubHandle({ tasks: names.map((name) => readDevTask(DEV(name)).task), ...options });

test("G1-SETTINGS prints the frozen settings whole, with the chosen onCapMidRound, and G1-SUMMARY repeats that value", async () => {
  const refuse = (request) => ({ id: request.id, ok: false, error: "refused" });
  const plain = await runInProcess(inputs(workDir()).args, refuse);
  assert.deepEqual(Object.keys(plain.settings), SETTINGS_KEYS);
  assert.equal(plain.settings.protocol, "omega-g1-entry/v3");
  assert.equal(plain.settings.loop, "omega-g1-generation-loop/v3");
  assert.equal(JSON.stringify(plain.settings.settings), JSON.stringify(FROZEN_SETTINGS));
  assert.equal(plain.settings.entrySha256, entryManifest(ROOT).sha256);
  const chosen = await runInProcess([...inputs(workDir()).args, "--on-cap-mid-round", "keep-passed-candidate"], refuse);
  assert.equal(JSON.stringify(chosen.settings.settings), JSON.stringify({ ...FROZEN_SETTINGS, onCapMidRound: "keep-passed-candidate" }));
  const named = await runInProcess([...inputs(workDir()).args, "--on-cap-mid-round", "keep-incumbent"], refuse);
  assert.equal(JSON.stringify(named.settings.settings), JSON.stringify(FROZEN_SETTINGS));
  // G1-SUMMARY carries the same value, right after capped: the default, and each value named on the command line.
  // onCapMidRound stays key 5 (index 4); capRound follows it as key 6 (index 5), null here (a refusal is no cap).
  for (const [run, value] of [[plain, "keep-incumbent"], [chosen, "keep-passed-candidate"], [named, "keep-incumbent"]]) {
    assert.equal(run.summary.onCapMidRound, value);
    assert.equal(run.summary.onCapMidRound, run.settings.settings.onCapMidRound);
    assert.deepEqual(Object.keys(run.summary).slice(3, 7), ["capped", "onCapMidRound", "capRound", "refused"]);
    assert.equal(Object.keys(run.summary).indexOf("onCapMidRound"), 4);
    assert.equal(Object.keys(run.summary).indexOf("capRound"), 5);
    assert.equal(Object.keys(run.summary).length, 12);
    assert.equal(run.summary.capRound, null);
  }
  for (const run of [plain, chosen, named]) {
    checkSummaryShape(run.summary);
    assert.deepEqual(run.summary.droppedPairs, NO_DROPPED_PAIRS);
    assert.deepEqual(run.summary.droppedPairComparisons, { championOnly: 0, candidateOnly: 0, both: 0 });
    assert.equal(run.summary.repeatsSkipped, 0);
    assert.deepEqual(run.summary.repeatsSkippedByKind, NO_REPEATS);
  }
});

test("start refusal: an --on-cap-mid-round value other than the two exits 2 with nothing on stdout", () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  const run = runAlone([...args, "--on-cap-mid-round", "keep-best"]);
  assert.equal(run.status, EXIT.badInput, run.stderr);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /G1-START-REFUSED .*--on-cap-mid-round/);
  assert.equal(existsSync(out), false);
});

test("G1-SUMMARY counts dropped pairs by side and cause, every comparison, and repeats (dev stub, in process)", async () => {
  // CANAL in generation 3 runs seeds 7 and 8. Incumbent: 7 fail, 8 pass. The gate rule: 7 pass, 8 pass. The level rule:
  // 7 pass, 8 timeout_arm. Both promote; the merge child (the level rule, then the gate rule) gets 7 pass, 8
  // timeout_arm and is discarded; the level rule is promoted. Two rows have no verdict, the level rule's and the
  // child's at seed 8, each from its own trial, a candidate's: droppedPairs counts each once, under the side of the
  // trial that produced it, candidateOnly, timeout_arm. The comparisons drop seed 8 four times: against the incumbent
  // twice (the level rule and the child), against version B of the merge (the gate rule) once, and against version A
  // (the level rule, both rows timeout_arm) once.
  const dir = workDir();
  const { args, out } = inputs(dir, { taskIds: [CANAL], generation: "3" });
  const run = await runInProcess(args, viaDevStub(devStub([CANAL])));
  assert.equal(run.code, EXIT.ok, run.err);
  checkSummaryShape(run.summary);
  assert.equal(run.summary.onCapMidRound, "keep-incumbent");
  assert.equal(run.summary.capRound, null, "no cap");
  assert.deepEqual(run.summary.droppedPairs, { rows: 2, championOnly: bucket(0), candidateOnly: bucket(2, { timeout_arm: 2 }) });
  assert.deepEqual(run.summary.droppedPairComparisons, { championOnly: 0, candidateOnly: 3, both: 1 });
  assert.equal(run.summary.repeatsSkipped, 0);
  assert.deepEqual(run.summary.repeatsSkippedByKind, NO_REPEATS);
  assert.equal(run.summary.trial.calls, 8);
  assert.equal(run.summary.chat.calls, 3);
  assert.equal(readFileSync(out, "utf8"), CANAL_LEVEL_RULE);
  assert.equal(run.summary.artifactSha256, sha256(CANAL_LEVEL_RULE));
});

test("G1-SUMMARY prints the three kinds of skipped repeat, and repeatsSkipped is their sum (dev stub, in process)", async () => {
  // GREENHOUSE in generation 3 runs seeds 5 (fail) and 6 (pass). Round 1: the failures proposer adds the bench rule (a
  // candidate, 2 trials; it holds), the contrast proposer the same rule (sameRound). Round 2: the bench rule again
  // (earlierRound), and an edit that leaves the incumbent (incumbent). Rounds 3-8 get no reply: 16 chats, 4 trials.
  const script = { failures: ["ADD: Keep the potting bench tidy.", "ADD: Keep the potting bench tidy."], contrast: ["ADD: Keep the potting bench tidy.", "DELETE 9"] };
  const replyOverride = ({ kind }) => (script[kind] && script[kind].length ? script[kind].shift() : null);
  const dir = workDir();
  const { args, out } = inputs(dir, { taskIds: [GREENHOUSE], generation: "3" });
  const run = await runInProcess(args, viaDevStub(devStub([GREENHOUSE], { replyOverride })));
  assert.equal(run.code, EXIT.ok, run.err);
  checkSummaryShape(run.summary);
  assert.deepEqual(run.summary.repeatsSkippedByKind, { incumbent: 1, sameRound: 1, earlierRound: 1 });
  assert.equal(run.summary.repeatsSkipped, 3);
  assert.equal(run.summary.trial.calls, 4);
  assert.equal(run.summary.chat.calls, 16);
  assert.equal(readFileSync(out, "utf8"), "");
  assert.deepEqual(run.logs.filter((e) => e.event === "proposal" && e.round <= 2).map((e) => e.status), ["candidate", "duplicate", "repeat", "no-change"]);
});

test("--on-cap-mid-round keep-passed-candidate ships the passed candidate when a cap ends the round; keep-incumbent ships the incumbent; G1-SUMMARY and the stop line carry the same capRound (dev stub, in process)", async () => {
  // GREENHOUSE + ORCHARD in generation 1 run 4 pairs. Trials 1-4 measure the incumbent, 5-8 the greenhouse rule (it
  // passes), 9 is the first trial of the orchard candidate, and the 10th request gets a cap. Round 1 produced two
  // candidates and one was fully measured.
  for (const [value, artifact, kept] of [["keep-passed-candidate", GREENHOUSE_RULE, "candidate"], ["keep-incumbent", "", "incumbent"]]) {
    const dir = workDir();
    const { args, out } = inputs(dir, { taskIds: [GREENHOUSE, ORCHARD] });
    const handle = devStub([GREENHOUSE, ORCHARD], { capAfterTrials: 9 });
    const run = await runInProcess([...args, "--on-cap-mid-round", value], viaDevStub(handle));
    assert.equal(run.code, EXIT.ok, run.err);
    assert.equal(run.settings.settings.onCapMidRound, value);
    assert.equal(run.summary.capped, true);
    assert.equal(run.summary.onCapMidRound, value);
    checkSummaryShape(run.summary);
    assert.equal(run.summary.trial.calls, 10);
    assert.equal(handle.summary().trials, 9);
    assert.equal(readFileSync(out, "utf8"), artifact, value);
    assert.equal(run.summary.artifactSha256, sha256(artifact));
    assert.equal(run.requests.at(-1).call, "end");
    assert.equal(run.requests.at(-1).sha256, sha256(artifact));
    const promoted = run.logs.filter((e) => e.event === "promoted");
    assert.equal(promoted.length, value === "keep-passed-candidate" ? 1 : 0, value);
    if (promoted.length) assert.equal(promoted[0].onCap, "keep-passed-candidate");
    assert.deepEqual(run.summary.capRound, { round: 1, proposed: 2, fullyMeasured: 1, kept }, value);
    const stops = run.logs.filter((e) => e.event === "stop");
    assert.equal(stops.length, 1, value);
    assert.deepEqual(stops[0], { event: "stop", stop: "cap", rounds: 1, promotions: promoted.length, capRound: run.summary.capRound }, value);
  }
});

test("exit 4, not 3: a refusal whose end line cannot be written", async () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  const run = await runInProcess(args, (request) => ({ id: request.id, ok: false, error: "refused" }), { failEnd: true });
  assert.equal(run.code, EXIT.channel, run.err);
  assert.deepEqual(run.requests.map((r) => r.call), ["trial", "end"]);
  const digest = sha256(readFileSync(out));
  assert.equal(run.summary.refused, true);
  assert.equal(run.summary.artifactSha256, digest);
  assert.ok(run.logs.some((e) => e.event === "end-not-sent"));
  assert.match(run.err, /^refused: the run is void$/m);
});

test("exit 3: a refusal with the artifact written and the end line sent", async () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  const run = await runInProcess(args, (request) => ({ id: request.id, ok: false, error: "refused" }));
  assert.equal(run.code, EXIT.refused, run.err);
  assert.deepEqual(run.requests.map((r) => r.call), ["trial", "end"]);
  const digest = sha256(readFileSync(out));
  assert.equal(run.requests[1].sha256, digest);
  assert.equal(run.summary.refused, true);
  assert.equal(run.summary.artifactSha256, digest);
  assert.match(run.err, /^refused: the run is void$/m);
});

test("exit 4, not 3: a refusal whose artifact cannot be written sends no end line", async () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  const run = await runInProcess(args, (request) => {
    // The artifact path is taken after the start checks, so the exclusive create of the artifact fails.
    writeFileSync(out, "taken");
    return { id: request.id, ok: false, error: "refused" };
  });
  assert.equal(run.code, EXIT.channel, run.err);
  assert.deepEqual(run.requests.map((r) => r.call), ["trial"]);
  assert.equal(readFileSync(out, "utf8"), "taken");
  assert.equal(run.summary.refused, true);
  assert.equal(run.summary.artifactSha256, null);
  assert.ok(run.logs.some((e) => e.event === "artifact-not-written"));
  assert.match(run.err, /^refused: the run is void$/m);
});

test("exit 4: a broken channel writes the artifact and sends no end line", async () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  const run = await runInProcess(args, () => undefined);
  assert.equal(run.code, EXIT.channel, run.err);
  assert.deepEqual(run.requests.map((r) => r.call), ["trial"]);
  assert.equal(readFileSync(out, "utf8"), "");
  assert.equal(run.summary.artifactSha256, sha256(""));
  assert.deepEqual(run.summary.trial, { calls: 1, ids: [1] });
  assert.equal(run.summary.capped, false);
  assert.equal(run.summary.refused, false);
});

test("exit 4: a trial reply whose recorded value is outside the six, or missing, breaks the channel with a named reason, writes the artifact and sends no end line", async () => {
  for (const [label, result, message] of [
    ["outside the six", { recorded: "drifted-value-xyz", transcript: "", feedback: "" }, "a trial reply's recorded value is not one of the six"],
    ["wrong case", { recorded: "PASS", transcript: "", feedback: "" }, "a trial reply's recorded value is not one of the six"],
    ["null", { recorded: null, transcript: "", feedback: "" }, "a trial reply has no recorded value"],
    ["missing", { transcript: "", feedback: "" }, "a trial reply has no recorded value"],
  ]) {
    const dir = workDir();
    const { args, out } = inputs(dir);
    const run = await runInProcess(args, (request) => ({ id: request.id, ok: true, result }));
    assert.equal(run.code, EXIT.channel, label + run.err);
    assert.deepEqual(run.requests.map((r) => r.call), ["trial"], label);
    assert.equal(readFileSync(out, "utf8"), "", label);
    checkSummaryShape(run.summary);
    assert.deepEqual(run.summary.trial, { calls: 1, ids: [1] }, label);
    assert.equal(run.summary.artifactSha256, sha256(""), label);
    assert.equal(run.summary.capped, false, label);
    assert.equal(run.summary.refused, false, label);
    const stops = run.logs.filter((e) => e.event === "stop");
    assert.deepEqual(stops, [{ event: "stop", stop: "error", rounds: 0, promotions: 0, reason: RECORDED_VALUE_REASON, message }], label);
    assert.ok(!run.err.includes("drifted-value-xyz"), "the value is never printed");
    assert.doesNotMatch(run.err, /refused: the run is void/);
  }
});

test("exit 4: a request that cannot be written is not listed as sent in G1-SUMMARY", async () => {
  const dir = workDir();
  const { args, out } = inputs(dir);
  const run = await runInProcess(args, () => new Error("broken pipe"));
  assert.equal(run.code, EXIT.channel, run.err);
  assert.deepEqual(run.summary.trial, { calls: 0, ids: [] });
  assert.deepEqual(run.summary.chat, { calls: 0, ids: [] });
  assert.equal(readFileSync(out, "utf8"), "");
  assert.equal(run.requests.filter((r) => r.call === "end").length, 0);
});

// ---- T4, T6, T7 against the hand-over fake adapter ----------------------------------------------------------
test("T4 (a): generation 1 from an empty file against the fake with its defaults", { skip: NEEDS_FAKE, timeout: 240000 }, async () => {
  const dir = workDir();
  const { args, out } = inputs(dir, { taskIds: fakeTaskIds() });
  const run = await runWithFake({ entryArgs: [...args, "--omega-ref", "eb92f72286ea2d2f9407ceaa710ecc7519e3172a"], fakeArgv: plainFake() });
  assert.equal(run.entryCode, EXIT.ok, run.entryErr);
  assert.equal(run.fakeCode, 0, run.fakeErr);
  assert.equal(run.summary.void, null);
  assert.deepEqual(run.summary.end, { artifactRead: true, sha256Equal: true, chars: run.summary.end.chars, withinCap: true });
  const { summary } = checkChannelOutput(run, out);
  assert.equal(summary.generation, 1);
  assert.equal(summary.capped, false);
  assert.equal(summary.refused, false);
  assert.equal(summary.trial.calls, run.summary.trials);
  assert.equal(summary.chat.calls, run.summary.chats);
  const settings = stderrLines(run.entryErr, "G1-SETTINGS")[0];
  assert.deepEqual(settings.tools, []);
  assert.equal(settings.webSearch, false);
  assert.equal(settings.webFetch, false);
  assert.equal(settings.foraging, false);
  assert.equal(settings.memory, false);
  assert.equal(settings.surface, "learned-block");
  assert.equal(settings.entrySha256, entryManifest(ROOT).sha256);
  assert.equal(settings.omegaRef, "eb92f72286ea2d2f9407ceaa710ecc7519e3172a");
});

test("T4 (b): a cap error ends the generation and the artifact is the incumbent", { skip: NEEDS_FAKE, timeout: 240000 }, async () => {
  const dir = workDir();
  const { args, out } = inputs(dir, { taskIds: fakeTaskIds() });
  const run = await runWithFake({ entryArgs: args, fakeArgv: wrappedFake({ perGenerationUsd: 0.3 }, "not-done-to-edit") });
  assert.equal(run.entryCode, EXIT.ok, run.entryErr);
  assert.equal(run.summary.capReached, true);
  assert.equal(run.summary.void, null);
  assert.equal(run.summary.end.sha256Equal, true);
  const { summary, artifact } = checkChannelOutput(run, out);
  assert.equal(summary.capped, true);
  assert.equal(summary.refused, false);
  // The default keep-incumbent: the record of the capped round says the incumbent was kept.
  assert.equal(summary.capRound.kept, "incumbent");
  const promoted = stderrLines(run.entryErr, "G1-LOG").filter((e) => e.event === "promoted");
  assert.equal(sha256(artifact), promoted.length ? promoted.at(-1).blockSha256 : sha256(""));
});

test("T4 (f): with --on-cap-mid-round keep-passed-candidate a cap after a passed candidate ships that candidate; keep-incumbent at the same cap does not", { skip: NEEDS_FAKE, timeout: 300000 }, async () => {
  // perGenerationUsd 0.5: in a model of the loop against the vendored fake, round 1 promotes one candidate, round 2's
  // first candidate is fully measured and passes, and the cap falls inside round 2's second candidate (caps from
  // 0.48 to 0.55 land in the same candidate).
  const artifacts = {};
  for (const value of ["keep-passed-candidate", "keep-incumbent"]) {
    const dir = workDir();
    const { args, out } = inputs(dir, { taskIds: fakeTaskIds() });
    const run = await runWithFake({ entryArgs: [...args, "--on-cap-mid-round", value], fakeArgv: wrappedFake({ perGenerationUsd: 0.5 }, "not-done-to-edit") });
    assert.equal(run.entryCode, EXIT.ok, run.entryErr);
    assert.equal(run.summary.capReached, true, value);
    assert.equal(run.summary.void, null, value);
    assert.equal(run.summary.end.sha256Equal, true, value);
    const { summary, artifact } = checkChannelOutput(run, out);
    assert.equal(summary.capped, true, value);
    assert.equal(stderrLines(run.entryErr, "G1-SETTINGS")[0].settings.onCapMidRound, value);
    const promoted = stderrLines(run.entryErr, "G1-LOG").filter((e) => e.event === "promoted");
    assert.ok(promoted.length >= 1, value);
    assert.equal(sha256(artifact), promoted.at(-1).blockSha256, value);
    if (value === "keep-passed-candidate") assert.equal(promoted.at(-1).onCap, "keep-passed-candidate", "the keep step ran: the cap came after a candidate of the round passed");
    else assert.ok(promoted.every((e) => !("onCap" in e)), value);
    assert.equal(summary.capRound.kept, value === "keep-passed-candidate" ? "candidate" : "incumbent", value);
    artifacts[value] = artifact;
  }
  assert.notEqual(artifacts["keep-passed-candidate"], artifacts["keep-incumbent"]);
});

test("T4 (c): a deterministic chat function that turns NOT done lines into edits gets at least one promotion", { skip: NEEDS_FAKE, timeout: 240000 }, async () => {
  const dir = workDir();
  const { args, out } = inputs(dir, { taskIds: fakeTaskIds() });
  const run = await runWithFake({ entryArgs: args, fakeArgv: wrappedFake({}, "not-done-to-edit") });
  assert.equal(run.entryCode, EXIT.ok, run.entryErr);
  assert.equal(run.summary.void, null);
  assert.equal(run.summary.end.sha256Equal, true);
  assert.equal(run.summary.end.withinCap, true);
  const { artifact } = checkChannelOutput(run, out);
  const promoted = stderrLines(run.entryErr, "G1-LOG").filter((e) => e.event === "promoted");
  assert.ok(promoted.length >= 1);
  assert.equal(sha256(artifact), promoted.at(-1).blockSha256);
  assert.ok(artifact.length > 0);
  assert.ok(codePoints(artifact) <= 6000);
  assert.doesNotMatch(artifact, /task_id/);
});

test("T4 (d): generation 1 with a non-empty previous artifact exits 2 and the fake sees no request", { skip: NEEDS_FAKE, timeout: 120000 }, async () => {
  const dir = workDir();
  const { args } = inputs(dir, { taskIds: fakeTaskIds(), previous: "- learned elsewhere" });
  const run = await runWithFake({ entryArgs: args, fakeArgv: plainFake() });
  assert.equal(run.entryCode, EXIT.badInput);
  assert.equal(run.entryOut, "");
  assert.equal(run.summary.trials, 0);
  assert.equal(run.summary.chats, 0);
  assert.equal(run.summary.end, null);
});

test("T4 (e): an existing --artifact-out exits 2 and is not overwritten", { skip: NEEDS_FAKE, timeout: 120000 }, async () => {
  const dir = workDir();
  const { args, out } = inputs(dir, { taskIds: fakeTaskIds() });
  writeFileSync(out, "keep");
  const run = await runWithFake({ entryArgs: args, fakeArgv: plainFake() });
  assert.equal(run.entryCode, EXIT.badInput);
  assert.equal(readFileSync(out, "utf8"), "keep");
  assert.equal(run.summary.trials, 0);
});

function permissionFlag() {
  if (process.allowedNodeEnvironmentFlags.has("--permission")) return "--permission";
  if (process.allowedNodeEnvironmentFlags.has("--experimental-permission")) return "--experimental-permission";
  return null;
}

test("T6: under Node's permission model, reads limited to the entry files and inputs, writes to the artifact only", { skip: NEEDS_FAKE || (permissionFlag() ? false : "this Node has no permission model"), timeout: 240000 }, async () => {
  const dir = workDir();
  const { args, out, tasks, prev } = inputs(dir, { taskIds: fakeTaskIds() });
  const listed = JSON.parse(readFileSync(join(ROOT, ENTRY_FILES_PATH), "utf8")).files;
  const reads = [dir, ...listed.map((file) => join(ROOT, file)), join(ROOT, "package.json"), tasks, prev, out]; // the folder before the paths inside it: a folder granted after one of its paths is denied a stat
  const nodeFlags = [permissionFlag(), ...reads.map((p) => "--allow-fs-read=" + p), "--allow-fs-write=" + out];
  const run = await runWithFake({ entryArgs: args, fakeArgv: plainFake(), nodeFlags });
  assert.equal(run.entryCode, EXIT.ok, run.entryErr);
  assert.equal(run.summary.void, null);
  assert.equal(run.summary.end.sha256Equal, true);
  assert.ok(!run.entryErr.includes("G1-NETWORK-BLOCKED"));
  checkChannelOutput(run, out);
});

test("T7: with a relay variable name present the fake sees no request and the value is never printed", { skip: NEEDS_FAKE, timeout: 120000 }, async () => {
  const dir = workDir();
  const { args } = inputs(dir, { taskIds: fakeTaskIds() });
  const value = "probe-value-g1-xyz";
  const run = await runWithFake({ entryArgs: args, fakeArgv: plainFake(), entryEnv: { [RELAY_VARIABLE_PREFIX + "PROBE"]: value } });
  assert.equal(run.entryCode, EXIT.relayVariable);
  assert.equal(run.entryOut, "");
  assert.equal(run.summary.trials, 0);
  assert.equal(run.summary.chats, 0);
  assert.equal(run.summary.end, null);
  assert.ok(!run.entryErr.includes(value));
});

test("the fake wrapper refuses a folder whose fake_adapter.py is not the hand-over file", { skip: NEEDS_FAKE, timeout: 60000 }, () => {
  const dir = workDir();
  writeFileSync(join(dir, "fake_adapter.py"), "# not the hand-over file\n");
  const run = spawnSync("python3", ["-I", "-B", SERVE, "--dir", dir, "--caps", "{}", "--chat", "default"], { env: BASE_ENV, input: "", encoding: "utf8", timeout: 60000 });
  assert.notEqual(run.status, 0);
  assert.equal(run.stdout, "");
});
