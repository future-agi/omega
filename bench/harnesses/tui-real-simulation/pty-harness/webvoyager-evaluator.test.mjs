import assert from "node:assert/strict";
import test from "node:test";
import {
  WEBVOYAGER_GOLD_ENV,
  WEBVOYAGER_ORACLE_KIND,
  classifyWebVoyagerReference,
  evaluateWebVoyagerTask,
  isWebVoyagerTask,
  matchWebVoyagerGoldenAnswer,
  normalizeWebVoyagerText,
  parseWebVoyagerGoldenTokens,
  runWebVoyagerGoldCheck,
  webVoyagerEvaluatorSupport,
} from "./webvoyager-evaluator.mjs";

function goldenTask(ans, overrides = {}) {
  const reference = { type: "golden", ans };
  const classified = classifyWebVoyagerReference(reference);
  return {
    id: "webvoyager-test-0",
    family: "webvoyager",
    runnable: classified.runnable,
    ...(classified.runnable ? {} : { runnableReason: classified.reason }),
    webvoyager: {
      siteName: "Test",
      siteSlug: "test",
      sourceId: "Test--0",
      index: 0,
      startUrl: "https://example.com/",
      reference,
      ...(classified.runnable ? { matchTokens: classified.tokens } : {}),
    },
    ...overrides,
  };
}

test("normalizeWebVoyagerText folds case, punctuation, and trademark glyphs", () => {
  assert.equal(normalizeWebVoyagerText("  Quest Lumaflex™ Band! "), "quest lumaflex band");
  assert.equal(normalizeWebVoyagerText("v4.0.2, on Jun 17, 2021"), "v4 0 2 on jun 17 2021");
});

test("parseWebVoyagerGoldenTokens keeps quoted titles whole and splits list facts", () => {
  const parsed = parseWebVoyagerGoldenTokens("'Vegan Chocolate Chip, Oatmeal, and Nut Cookies', 4.9 star, 67 viewers (> 60)");
  assert.equal(parsed.checkable, true);
  assert.deepEqual(parsed.tokens, ["vegan chocolate chip oatmeal and nut cookies", "4 9 star", "67 viewers"]);
});

test("parseWebVoyagerGoldenTokens strips the grammatical list conjunction from the final item", () => {
  // "..., and X" / "..., or X" joins the last list item with grammar glue; the "and"/"or" is not part
  // of the fact, so an agent answer that lists X without a preceding conjunction must still match.
  const andList = parseWebVoyagerGoldenTokens(
    "Econometrics (econ.EM), General Economics (econ.GN), and Theoretical Economics (econ.TH)"
  );
  assert.equal(andList.checkable, true);
  assert.deepEqual(andList.tokens, ["econometrics", "general economics", "theoretical economics"]);
  const orList = parseWebVoyagerGoldenTokens("red, green, or blue");
  assert.deepEqual(orList.tokens, ["red", "green", "blue"]);
  // A quoted title that genuinely begins with "And" keeps it (only list items are stripped).
  const titled = parseWebVoyagerGoldenTokens("'And Then There Were None', 4.5 star");
  assert.deepEqual(titled.tokens, ["and then there were none", "4 5 star"]);
});

test("parseWebVoyagerGoldenTokens rejects non-checkable golden shapes", () => {
  assert.equal(parseWebVoyagerGoldenTokens("'Best Cookies', <Ingredients>").checkable, false);
  assert.equal(parseWebVoyagerGoldenTokens("-----").checkable, false);
  assert.equal(parseWebVoyagerGoldenTokens("QR code image, Action: add to chart").checkable, false);
  assert.equal(parseWebVoyagerGoldenTokens("Any 2 of 'Send to Apple', 'Visit a Genius'").checkable, false);
  const prose = parseWebVoyagerGoldenTokens(
    "This recent climate change has been caused by human activity mainly the widespread use of fossil fuels in homes and factories and transport",
  );
  assert.equal(prose.checkable, false);
  assert.equal(parseWebVoyagerGoldenTokens("").checkable, false);
});

test("classifyWebVoyagerReference is runnable only for checkable golden references", () => {
  assert.equal(classifyWebVoyagerReference({ type: "golden", ans: "Booking Holdings Inc." }).runnable, true);
  assert.equal(classifyWebVoyagerReference({ type: "possible", ans: "Booking Holdings Inc." }).runnable, false);
  assert.equal(classifyWebVoyagerReference(undefined).runnable, false);
  assert.match(classifyWebVoyagerReference({ type: "possible", ans: "x" }).reason, /possible/u);
});

test("matchWebVoyagerGoldenAnswer passes a known-good answer and fails a known-bad one", () => {
  const { tokens } = parseWebVoyagerGoldenTokens("'Widget Pro', 4.5 star, 120 reviews");
  const good = matchWebVoyagerGoldenAnswer(tokens, "The best match is the Widget Pro, rated 4.5 star with 120 reviews.");
  assert.equal(good.pass, true);
  assert.equal(good.matchedCount, 3);
  const bad = matchWebVoyagerGoldenAnswer(tokens, "The best match is the Gadget Max with 3 stars and 12 reviews.");
  assert.equal(bad.pass, false);
});

test("matchWebVoyagerGoldenAnswer enforces word boundaries on numeric facts", () => {
  const { tokens } = parseWebVoyagerGoldenTokens("3");
  assert.equal(matchWebVoyagerGoldenAnswer(tokens, "There are 13 results.").pass, false);
  assert.equal(matchWebVoyagerGoldenAnswer(tokens, "There are 3 results.").pass, true);
  const teams = parseWebVoyagerGoldenTokens("10 teams have Los Angeles in their name").tokens;
  assert.equal(matchWebVoyagerGoldenAnswer(teams, "110 teams have los angeles in their name").pass, false);
});

test("matchWebVoyagerGoldenAnswer handles CJK tokens without space boundaries", () => {
  const { tokens } = parseWebVoyagerGoldenTokens("可持续性");
  assert.equal(matchWebVoyagerGoldenAnswer(tokens, "它的中文翻译是可持续性。").pass, true);
  assert.equal(matchWebVoyagerGoldenAnswer(tokens, "它的中文翻译是别的词。").pass, false);
});

test("evaluateWebVoyagerTask returns undefined for other families", () => {
  assert.equal(evaluateWebVoyagerTask({ task: { family: "webarena" }, answer: "x" }), undefined);
  assert.equal(isWebVoyagerTask({ family: "webvoyager" }), false);
});

test("evaluateWebVoyagerTask grades a runnable task deterministically", () => {
  const task = goldenTask("'Widget Pro', 4.5 star, 120 reviews");
  const pass = evaluateWebVoyagerTask({ task, answer: "Found Widget Pro: 4.5 star, 120 reviews." });
  assert.equal(pass.kind, WEBVOYAGER_ORACLE_KIND);
  assert.equal(pass.required, true);
  assert.equal(pass.pass, true);
  assert.equal(pass.evidence.evaluated, true);
  assert.equal(pass.evidence.referenceValuesRedacted, true);
  const fail = evaluateWebVoyagerTask({ task, answer: "Could not find anything relevant." });
  assert.equal(fail.pass, false);
});

test("evaluateWebVoyagerTask never leaks reference values into the result", () => {
  const task = goldenTask("'Zephyr Quantum Widget', 4.5 star, 120 reviews");
  const rendered = JSON.stringify(evaluateWebVoyagerTask({ task, answer: "no idea" })).toLowerCase();
  assert.equal(rendered.includes("zephyr"), false);
  assert.equal(rendered.includes("quantum"), false);
  assert.equal(rendered.includes("120 reviews"), false);
});

test("evaluateWebVoyagerTask fails closed without an answer or without a deterministic reference", () => {
  const task = goldenTask("Booking Holdings Inc.");
  const noAnswer = evaluateWebVoyagerTask({ task });
  assert.equal(noAnswer.pass, false);
  assert.equal(noAnswer.evidence.failClosed, true);
  const possible = goldenTask("Booking Holdings Inc.");
  possible.webvoyager.reference = { type: "possible", ans: "Booking Holdings Inc." };
  possible.runnable = false;
  possible.runnableReason = "reference is type='possible'";
  delete possible.webvoyager.matchTokens;
  const unsupported = evaluateWebVoyagerTask({ task: possible, answer: "Booking Holdings Inc." });
  assert.equal(unsupported.pass, false);
  assert.equal(unsupported.evidence.evaluated, false);
});

test("evaluateWebVoyagerTask refuses to grade when stored matchTokens drifted", () => {
  const task = goldenTask("Booking Holdings Inc.");
  task.webvoyager.matchTokens = ["something else entirely"];
  const support = webVoyagerEvaluatorSupport(task);
  assert.equal(support.supported, false);
  assert.match(support.reason, /drifted/u);
  const graded = evaluateWebVoyagerTask({ task, answer: "Booking Holdings Inc." });
  assert.equal(graded.pass, false);
  assert.equal(graded.evidence.failClosed, true);
});

test("runWebVoyagerGoldCheck is flag-gated and self-consistent", () => {
  const task = goldenTask("'Widget Pro', 4.5 star, 120 reviews");
  assert.throws(() => runWebVoyagerGoldCheck(task, { env: {} }), new RegExp(WEBVOYAGER_GOLD_ENV, "u"));
  const receipt = runWebVoyagerGoldCheck(task, { confirmGold: true });
  assert.equal(receipt.goldenPass, true);
  assert.equal(receipt.negativeControlPass, false);
  assert.equal(receipt.pass, true);
});
