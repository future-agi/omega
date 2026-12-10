// Tests for the GAIA official question_scorer port. Every question/answer
// pair here is SYNTHETIC — real GAIA golds never appear in fixtures. The
// parity suite replays the same synthetic pairs through the official Python
// scorer.py (cached HF space snapshot) and requires verdict-identical output.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  evaluateGaiaAnswer,
  extractGaiaFinalAnswer,
  GAIA_SCORER_KIND,
  GAIA_SCORER_SOURCE,
  isGaiaTask,
  isPythonFloat,
  normalizeNumberStr,
  normalizeStr,
  pythonFloat,
  questionScorer,
  splitString,
} from "./gaia-evaluator.mjs";
import { assertPublicArtifactSafe, sanitizePublicEvaluator } from "./public-result.mjs";

// [modelAnswer, groundTruth, expectedPass, expectedMode] — synthetic only.
const SYNTHETIC_PAIRS = [
  // number path: exact equality after stripping $ % , from the model answer
  ["$2,000,000.50", "2000000.5", true, "number"],
  ["17%", "17", true, "number"],
  ["3.0", "3", true, "number"],
  ["  42 ", "42", true, "number"],
  ["-12.5", "-12.5", true, "number"],
  ["1e3", "1000", true, "number"],
  ["1_000", "1000", true, "number"],
  ["4", "3", false, "number"],
  ["approximately 3", "3", false, "number"],
  [null, "3", false, "number"],
  ["", "3", false, "number"],
  ["inf", "inf", true, "number"],
  ["nan", "nan", false, "number"],
  // list path: element-wise, numbers numeric, strings keep punctuation
  ["a, b, c", "a,b,c", true, "list"],
  ["A; b ;C", "a,b,c", true, "list"],
  ["a, b", "a,b,c", false, "list"],
  ["3, dog", "3.0,dog", true, "list"],
  ["3, cat", "3.0,dog", false, "list"],
  ["St. Petersburg,Paris", "St Petersburg,Paris", false, "list"],
  ["b,a", "a,b", false, "list"],
  ["$5,  10%", "5;10", true, "list"],
  // string path: whitespace removed, lowercased, punctuation removed
  ["Sea gull", "seagull", true, "string"],
  ["SEA-GULL!", "seagull", true, "string"],
  ["The seagull", "seagull", false, "string"],
  ["café", "cafe", false, "string"],
  ["fish, and chips.", "fish and chips", true, "string"],
  ["right (haha)", "right", false, "string"],
  ["", "", true, "string"],
  [null, "none", true, "string"],
  ["A  B\tC", "abc", true, "string"],
];

test("questionScorer grades every synthetic pair per the official rules", () => {
  for (const [answer, gold, expected, mode] of SYNTHETIC_PAIRS) {
    const scored = questionScorer(answer, gold);
    assert.equal(scored.mode, mode, `mode for ${JSON.stringify([answer, gold])}`);
    assert.equal(scored.pass, expected, `verdict for ${JSON.stringify([answer, gold])}`);
  }
});

test("pythonFloat mirrors Python float() acceptance", () => {
  assert.equal(pythonFloat("5."), 5);
  assert.equal(pythonFloat(".5"), 0.5);
  assert.equal(pythonFloat("+.5e-1"), 0.05);
  assert.equal(pythonFloat("1_000.5"), 1000.5);
  assert.equal(pythonFloat("  7  "), 7);
  assert.equal(pythonFloat("-inf"), -Infinity);
  assert.ok(Number.isNaN(pythonFloat("NaN")));
  for (const bad of ["", ".", "_1", "1_", "1__0", "1e", "abc", "1.2.3", "1 000"]) {
    assert.equal(pythonFloat(bad), undefined, `should reject ${JSON.stringify(bad)}`);
  }
  assert.equal(isPythonFloat("12"), true);
  assert.equal(isPythonFloat("twelve"), false);
});

test("normalizeNumberStr strips $/%/comma and falls back to Infinity", () => {
  assert.equal(normalizeNumberStr("$1,234.5"), 1234.5);
  assert.equal(normalizeNumberStr("99%"), 99);
  assert.equal(normalizeNumberStr("not a number"), Infinity);
});

test("splitString splits on comma and semicolon like re.split", () => {
  assert.deepEqual(splitString("a,b;c"), ["a", "b", "c"]);
  assert.deepEqual(splitString("a,,b"), ["a", "", "b"]);
});

test("normalizeStr removes whitespace, lowercases, and optionally strips punctuation", () => {
  assert.equal(normalizeStr("Sea   Gull!"), "seagull");
  assert.equal(normalizeStr("Sea Gull!", false), "seagull!");
  assert.equal(normalizeStr("A B C"), "abc");
});

test("extractGaiaFinalAnswer takes the last marker's line, else the whole answer", () => {
  assert.deepEqual(extractGaiaFinalAnswer("thinking...\nFINAL ANSWER: 42"), {
    answer: "42",
    extractedVia: "final-answer-marker",
  });
  assert.equal(extractGaiaFinalAnswer("FINAL ANSWER: a, b\nunrelated trailing prose").answer, "a, b");
  assert.equal(extractGaiaFinalAnswer("Final answer: draft\nmore\nFINAL ANSWER: final").answer, "final");
  assert.deepEqual(extractGaiaFinalAnswer("  plain answer  "), {
    answer: "plain answer",
    extractedVia: "whole-answer",
  });
  assert.equal(extractGaiaFinalAnswer(null).answer, "");
});

function syntheticGaiaTask(gold) {
  return {
    id: "gaia-validation-00000000-0000-4000-8000-000000000000",
    family: "gaia",
    gaia: { taskId: "00000000-0000-4000-8000-000000000000", level: 1, fileName: null },
    oracle: {
      kind: GAIA_SCORER_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateGaiaAnswer",
      finalAnswer: gold,
    },
  };
}

test("evaluateGaiaAnswer passes a correct FINAL ANSWER and fails a wrong one", () => {
  const task = syntheticGaiaTask("42");
  const pass = evaluateGaiaAnswer(task, "worked it out.\nFINAL ANSWER: 42");
  assert.equal(pass.kind, GAIA_SCORER_KIND);
  assert.equal(pass.required, true);
  assert.equal(pass.pass, true);
  assert.equal(pass.evidence.mode, "number");
  assert.equal(pass.evidence.referenceValuesRedacted, true);
  assert.equal(pass.evidence.extractedVia, "final-answer-marker");
  const fail = evaluateGaiaAnswer(task, "FINAL ANSWER: 41");
  assert.equal(fail.pass, false);
});

test("evaluateGaiaAnswer never echoes the reference answer in its result", () => {
  const gold = "synthetic-secret-reference-zx91";
  const result = evaluateGaiaAnswer(syntheticGaiaTask(gold), "FINAL ANSWER: something else");
  assert.equal(result.pass, false);
  assert.ok(!JSON.stringify(result).includes(gold), "gold leaked into the evaluation result");
  const publicOracle = sanitizePublicEvaluator(result);
  assertPublicArtifactSafe(publicOracle, { kind: "oracle" });
  assert.ok(!JSON.stringify(publicOracle).includes(gold));
});

test("evaluateGaiaAnswer ignores non-GAIA tasks and flags a missing reference", () => {
  assert.equal(evaluateGaiaAnswer({ family: "webarena" }, "x"), undefined);
  assert.equal(isGaiaTask({ family: "gaia", gaia: {} }), true);
  assert.equal(isGaiaTask({ family: "gaia" }), false);
  const missing = evaluateGaiaAnswer({ family: "gaia", gaia: {}, oracle: {} }, "x");
  assert.equal(missing.pass, false);
  assert.match(missing.error, /oracle\.finalAnswer/u);
});

// Parity against the OFFICIAL scorer.py (cached snapshot of the
// gaia-benchmark/leaderboard space at the ported revision). numpy is stubbed
// because scorer.py imports it without using it in question_scorer.
const OFFICIAL_SCORER_PY = resolve(
  homedir(),
  ".cache/huggingface/hub/spaces--gaia-benchmark--leaderboard/snapshots",
  GAIA_SCORER_SOURCE.revision,
  "scorer.py",
);

const PARITY_DRIVER = `
import contextlib, importlib.util, io, json, sys, types, warnings
sys.modules.setdefault("numpy", types.ModuleType("numpy"))
spec = importlib.util.spec_from_file_location("scorer", sys.argv[1])
scorer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scorer)
verdicts = []
for model_answer, ground_truth in json.load(sys.stdin):
    with contextlib.redirect_stdout(io.StringIO()):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            verdicts.append(bool(scorer.question_scorer(model_answer, ground_truth)))
print(json.dumps(verdicts))
`;

test("port is verdict-identical to the official scorer.py on all synthetic pairs", (t) => {
  if (!existsSync(OFFICIAL_SCORER_PY)) {
    t.skip(`official scorer.py snapshot not cached at ${OFFICIAL_SCORER_PY}`);
    return;
  }
  const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    t.skip("python3 unavailable for the parity check");
    return;
  }
  const pairs = SYNTHETIC_PAIRS.map(([answer, gold]) => [answer, gold]);
  const run = spawnSync("python3", ["-c", PARITY_DRIVER, OFFICIAL_SCORER_PY], {
    encoding: "utf8",
    input: JSON.stringify(pairs),
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `official scorer run failed: ${run.stderr}`);
  const official = JSON.parse(run.stdout);
  assert.equal(official.length, SYNTHETIC_PAIRS.length);
  SYNTHETIC_PAIRS.forEach(([answer, gold, expected], index) => {
    assert.equal(
      official[index],
      expected,
      `official verdict disagrees with fixture expectation for ${JSON.stringify([answer, gold])}`,
    );
    const ported = questionScorer(answer, gold).pass;
    assert.equal(
      ported,
      official[index],
      `port diverges from official scorer for ${JSON.stringify([answer, gold])}`,
    );
  });
});
