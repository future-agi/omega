// Tests for the deterministic BrowseComp exact-match evaluator. All pairs are
// synthetic: golds are encrypted in-test with the official XOR scheme, so no
// real benchmark answer appears in this file.
import assert from "node:assert/strict";
import test from "node:test";
import {
  BROWSECOMP_EXACT_MATCH_KIND,
  BROWSECOMP_GOLD_CHECK_KIND,
  BROWSECOMP_IGNORE_CONTESTED_ENV,
  BROWSECOMP_NORMALIZATION_VERSION,
  browseCompAnswersMatch,
  browseCompContestedEntry,
  browseCompTaskIsGradeable,
  decodeBrowseCompGold,
  decryptBrowseCompCiphertext,
  encryptBrowseCompPlaintext,
  evaluateBrowseCompTask,
  extractBrowseCompAnswerCandidates,
  isBrowseCompTask,
  normalizeBrowseCompAnswer,
  runBrowseCompGoldCheck,
} from "./browsecomp-evaluator.mjs";

const CANARY = "synthetic canary browsecomp-test only";

function syntheticTask(gold, overrides = {}) {
  return {
    id: "browsecomp-synthetic",
    family: "browsecomp",
    browsecomp: {
      rowIndex: 0,
      topic: "Synthetic",
      answerEncrypted: encryptBrowseCompPlaintext(gold, CANARY),
      canary: CANARY,
      goldSha256: "0".repeat(64),
    },
    ...overrides,
  };
}

test("official XOR scheme round-trips unicode plaintext", () => {
  const plaintext = "Café “Zürich” —答案 №7";
  const ciphertext = encryptBrowseCompPlaintext(plaintext, CANARY);
  assert.equal(decryptBrowseCompCiphertext(ciphertext, CANARY), plaintext);
});

test("decrypt rejects non-base64 ciphertext", () => {
  assert.throws(() => decryptBrowseCompCiphertext("not base64!!", CANARY), /base64/u);
});

test("normalization: case, whitespace, trailing space, punctuation, articles", () => {
  assert.equal(normalizeBrowseCompAnswer("  The Quest   Band. "), "quest band");
  assert.equal(normalizeBrowseCompAnswer("Michael "), "michael");
  assert.equal(normalizeBrowseCompAnswer("U.S. Open"), "us open");
});

test("normalization: unicode quotes, dashes, diacritics, ampersand, digit grouping", () => {
  assert.equal(normalizeBrowseCompAnswer("Blackwood’s Edinburgh Magazine, 1817–1858"), normalizeBrowseCompAnswer("Blackwood's Edinburgh Magazine, 1817-1858"));
  assert.equal(normalizeBrowseCompAnswer("Bahá"), "baha");
  assert.equal(normalizeBrowseCompAnswer("TV shows & movies"), "tv shows and movies");
  assert.equal(normalizeBrowseCompAnswer("1,266"), "1266");
});

test("numeric equivalence is exact-value only", () => {
  assert.equal(browseCompAnswersMatch("27", normalizeBrowseCompAnswer("27.0")), true);
  assert.equal(browseCompAnswersMatch("27", "28"), false);
  assert.equal(browseCompAnswersMatch("27", "approximately 27"), false);
  assert.equal(browseCompAnswersMatch("", ""), false);
});

test("candidate extraction: labelled answer, confidence tail, last line, full text", () => {
  const candidates = extractBrowseCompAnswerCandidates(
    "Explanation: dug through archives.\nExact Answer: Dame Garson Confidence: 85%\ntrailing note",
  );
  const labelled = candidates.filter((candidate) => candidate.via === "labeled");
  assert.equal(labelled.length, 1);
  assert.equal(labelled[0].text, "Dame Garson");
  assert.equal(candidates.some((candidate) => candidate.via === "last-line" && candidate.text === "trailing note"), true);
  assert.equal(candidates.some((candidate) => candidate.via === "full-text"), true);
});

test("known-good: labelled exact answer passes", () => {
  const task = syntheticTask("Dame Garson");
  const result = evaluateBrowseCompTask(task, {
    answer: "Explanation: found it in the citation trail.\nExact Answer: dame garson\nConfidence: 91%",
  });
  assert.equal(result.kind, BROWSECOMP_EXACT_MATCH_KIND);
  assert.equal(result.required, true);
  assert.equal(result.pass, true);
  assert.equal(result.evidence.matchedVia, "labeled");
  assert.equal(result.evidence.referenceValuesRedacted, true);
  assert.equal(result.evidence.normalization, BROWSECOMP_NORMALIZATION_VERSION);
});

test("known-good: bare last-line answer passes without a label", () => {
  const task = syntheticTask("ASCENT project 10");
  const result = evaluateBrowseCompTask(task, { answer: "After research I conclude:\nASCENT Project 10" });
  assert.equal(result.pass, true);
  assert.equal(result.evidence.matchedVia, "last-line");
});

test("known-bad: wrong answer fails", () => {
  const task = syntheticTask("Dame Garson");
  const result = evaluateBrowseCompTask(task, {
    answer: "Explanation: guessing.\nExact Answer: Lady Marmalade\nConfidence: 12%",
  });
  assert.equal(result.pass, false);
  assert.equal(result.evidence.matchedVia, null);
});

test("known-bad: superset answer is not exact and fails", () => {
  const task = syntheticTask("1980");
  const result = evaluateBrowseCompTask(task, { answer: "Exact Answer: around 1980 or 1981" });
  assert.equal(result.pass, false);
});

test("empty answer fails loud but graded", () => {
  const result = evaluateBrowseCompTask(syntheticTask("x1"), { answer: "   " });
  assert.equal(result.pass, false);
  assert.match(String(result.error), /no final answer/u);
});

test("undecodable gold fails the evaluation, never crashes the chain", () => {
  const task = syntheticTask("ok");
  task.browsecomp.canary = "wrong password";
  const result = evaluateBrowseCompTask(task, { answer: "Exact Answer: ok" });
  assert.equal(result.pass, false);
  assert.equal(typeof result.error, "string");
});

test("non-browsecomp tasks are not claimed by this oracle", () => {
  assert.equal(evaluateBrowseCompTask({ family: "webarena", browsecomp: {} }, { answer: "x" }), undefined);
  assert.equal(evaluateBrowseCompTask({ family: "browsecomp" }, { answer: "x" }), undefined);
  assert.equal(isBrowseCompTask(syntheticTask("x")), true);
});

test("evaluation output never contains the gold answer in any form", () => {
  const gold = "Zeynep Extremely-Unlikely-Token-9481";
  const task = syntheticTask(gold);
  for (const answer of [`Exact Answer: ${gold}`, "Exact Answer: wrong"]) {
    const serialized = JSON.stringify(evaluateBrowseCompTask(task, { answer: "Exact Answer: wrong" }));
    assert.equal(serialized.includes(gold), false);
    assert.equal(serialized.includes(normalizeBrowseCompAnswer(gold)), false);
    void answer;
  }
  // Passing evaluations echo nothing beyond via/counters either.
  const passing = JSON.stringify(evaluateBrowseCompTask(task, { answer: `Exact Answer: ${gold}` }));
  assert.equal(passing.includes(gold), false);
  assert.equal(passing.includes(normalizeBrowseCompAnswer(gold)), false);
});

test("gradeability predicate requires decodable non-empty gold", () => {
  assert.equal(browseCompTaskIsGradeable(syntheticTask("valid")), true);
  const broken = syntheticTask("valid");
  broken.browsecomp.canary = "wrong password";
  assert.equal(browseCompTaskIsGradeable(broken), false);
  const empty = syntheticTask("...");
  assert.equal(browseCompTaskIsGradeable(empty), false);
  assert.equal(browseCompTaskIsGradeable({ family: "browsecomp" }), false);
});

test("gold decode helper round-trips operator-side", () => {
  assert.equal(decodeBrowseCompGold(syntheticTask("Curved Hem")), "Curved Hem");
});

// --- grading-integrity: hyphen/dash separators are not deletions -----------

test("hyphen and space name variants normalize identically (regression: was over-strict)", () => {
  // Pre-fix behaviour deleted the hyphen, fusing tokens: "Marie-Anne" -> "marieanne",
  // which failed to match "Marie Anne" -> "marie anne". Post-fix both are "marie anne".
  assert.equal(normalizeBrowseCompAnswer("Marie-Anne"), "marie anne");
  assert.equal(normalizeBrowseCompAnswer("Marie-Anne"), normalizeBrowseCompAnswer("Marie Anne"));
  assert.equal(browseCompAnswersMatch(normalizeBrowseCompAnswer("Marie-Anne"), normalizeBrowseCompAnswer("Marie Anne")), true);
});

test("unicode dashes are also treated as separators (en-dash, em-dash, minus)", () => {
  for (const dashed of ["Marie–Anne", "Marie—Anne", "Marie−Anne", "Marie‐Anne"]) {
    assert.equal(normalizeBrowseCompAnswer(dashed), "marie anne");
  }
});

test("hyphen fix does NOT loosen a genuinely wrong answer", () => {
  const task = syntheticTask("Marie-Anne Dupont");
  // Spaced separator variant of the true answer still passes.
  assert.equal(evaluateBrowseCompTask(task, { answer: "Exact Answer: Marie Anne Dupont" }).pass, true);
  // A different name is still a fail — separators changed, correctness gate did not.
  assert.equal(evaluateBrowseCompTask(task, { answer: "Exact Answer: Marie Claire Dupont" }).pass, false);
});

// --- grading-integrity: contested-gold registry ----------------------------

test("contested-excluded task is dropped from grading, not counted as a failure", () => {
  const task = syntheticTask("Pinned Drifted Gold", { id: "browsecomp-synthetic-excluded" });
  const registry = {
    "browsecomp-synthetic-excluded": { contested: true, mode: "excluded", reason: "synthetic contested" },
  };
  assert.equal(browseCompTaskIsGradeable(task, { contestedRegistry: registry }), false);
  const result = evaluateBrowseCompTask(task, { answer: "Exact Answer: anything at all", contestedRegistry: registry });
  assert.equal(result.excluded, true);
  assert.equal(result.contested, true);
  assert.equal(result.required, false);
  assert.notEqual(result.pass, true); // never scored as a model win
  assert.equal(result.evidence.contestedMode, "excluded");
});

test("TUI_SIM_BROWSECOMP_IGNORE_CONTESTED bypasses the registry (audit path)", () => {
  const task = syntheticTask("Pinned Drifted Gold", { id: "browsecomp-synthetic-excluded" });
  const registry = {
    "browsecomp-synthetic-excluded": { contested: true, mode: "excluded", reason: "synthetic contested" },
  };
  const env = { [BROWSECOMP_IGNORE_CONTESTED_ENV]: "1" };
  assert.equal(browseCompContestedEntry(task, env, registry), undefined);
  // With the registry bypassed the pinned gold grades strictly: a wrong answer fails.
  assert.equal(browseCompTaskIsGradeable(task, { env, contestedRegistry: registry }), true);
  const result = evaluateBrowseCompTask(task, { answer: "Exact Answer: wrong", env, contestedRegistry: registry });
  assert.equal(result.required, true);
  assert.equal(result.pass, false);
});

test("contested-alias task accepts an operator-supplied alias without loosening wrong answers", () => {
  const task = syntheticTask("Pinned Gold Variant A", { id: "browsecomp-synthetic-alias" });
  const registry = {
    "browsecomp-synthetic-alias": {
      contested: true,
      mode: "alias",
      aliasesEncrypted: [{ answerEncrypted: encryptBrowseCompPlaintext("Accepted Alias B", CANARY), canary: CANARY }],
    },
  };
  // Pinned gold still passes.
  assert.equal(evaluateBrowseCompTask(task, { answer: "Exact Answer: Pinned Gold Variant A", contestedRegistry: registry }).pass, true);
  // The authoritative alias now also passes.
  const aliasResult = evaluateBrowseCompTask(task, { answer: "Exact Answer: Accepted Alias B", contestedRegistry: registry });
  assert.equal(aliasResult.pass, true);
  assert.equal(aliasResult.evidence.aliasCount, 1);
  // An unrelated wrong answer still fails.
  assert.equal(evaluateBrowseCompTask(task, { answer: "Exact Answer: Something Else Entirely", contestedRegistry: registry }).pass, false);
});

test("contested evaluation output never leaks gold or alias plaintext", () => {
  const gold = "Pinned-Secret-Token-7731";
  const alias = "Alias-Secret-Token-9902";
  const task = syntheticTask(gold, { id: "browsecomp-synthetic-alias" });
  const registry = {
    "browsecomp-synthetic-alias": {
      contested: true,
      mode: "alias",
      aliasesEncrypted: [{ answerEncrypted: encryptBrowseCompPlaintext(alias, CANARY), canary: CANARY }],
    },
  };
  const serialized = JSON.stringify(evaluateBrowseCompTask(task, { answer: `Exact Answer: ${alias}`, contestedRegistry: registry }));
  assert.equal(serialized.includes(gold), false);
  assert.equal(serialized.includes(alias), false);
  assert.equal(serialized.includes(normalizeBrowseCompAnswer(gold)), false);
  assert.equal(serialized.includes(normalizeBrowseCompAnswer(alias)), false);
});

test("non-contested tasks are unaffected: single accepted gold, exact-match preserved", () => {
  const task = syntheticTask("Dame Garson");
  const result = evaluateBrowseCompTask(task, { answer: "Exact Answer: Lady Marmalade" });
  assert.equal(result.pass, false);
  assert.equal(result.required, true);
  assert.equal(result.evidence.contested, undefined);
});

test("gold self-check is flag-gated and passes on its own gold", () => {
  const task = syntheticTask("The Dorset Culture");
  assert.throws(() => runBrowseCompGoldCheck(task, { env: {} }), /gated/u);
  const receipt = runBrowseCompGoldCheck(task, { confirmGold: true });
  assert.equal(receipt.kind, BROWSECOMP_GOLD_CHECK_KIND);
  assert.equal(receipt.pass, true);
  const viaEnv = runBrowseCompGoldCheck(task, { env: { TUI_SIM_BROWSECOMP_GOLD: "1" } });
  assert.equal(viaEnv.pass, true);
  assert.equal(JSON.stringify(receipt).includes("Dorset"), false);
});
