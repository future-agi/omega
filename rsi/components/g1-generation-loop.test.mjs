// T3: the G1 generation loop with injected trial and chat. Every trial answer comes from a listed dev task file
// through the dev stub; chat answers are the scripted replies those files carry (or, where a case says so, a reply
// the test chooses: that is a proposal, never a pass or fail). Selection is Omega's paired no-regression rule,
// newSolvesVerdict, imported unchanged by the loop.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BLOCK_RULE_SENTENCE,
  G1_GENERATION_LOOP_PROTOCOL,
  G1_SEEDS,
  G1_SETTINGS,
  NO_DATA_CAUSES,
  ON_CAP_MID_ROUND,
  RECORDED_VALUES,
  RECORDED_VALUE_REASON,
  SYSTEM_PROMPTS,
  applyEditOps,
  blockRules,
  buildMergeMessages,
  buildProposerMessages,
  chooseMinibatch,
  emptyDroppedPairs,
  pairKey,
  pairedVerdict,
  parseEditOps,
  printedSettings,
  promptKindOf,
  recordedValueOf,
  renderNumberedRules,
  runG1GenerationLoopSelftest,
  runGeneration,
  transcriptForPrompt,
} from "./g1-generation-loop.mjs";
import { codePointLength, countIdentifierLike, isNormalizedBlock } from "./g1-learned-block.mjs";
import { createDevStubHandle, readDevTask } from "../../experiments/rsi-g1-entry/dev-stub-handle.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEV = (name) => join(ROOT, "experiments/rsi-g1-entry/dev-tasks", name + ".json");
const GREENHOUSE = "dev-greenhouse-rota";
const BELL = "dev-bell-tower-trap";
const LIGHTHOUSE = "dev-lighthouse-log-tokens";
const HIVE = "dev-hive-inspection-long";
const ORCHARD = "dev-orchard-marker";
const FERRY = "dev-ferry-crossing-infra";
const CANAL = "dev-canal-lock-causes";
const ALL = [GREENHOUSE, BELL, LIGHTHOUSE, HIVE, ORCHARD, FERRY];
const GREENHOUSE_RULE = "- Mist the fern trays before noon on every rota day.";
const ORCHARD_RULE = "- Steady the ladder against the trunk before you climb.";
// The orchard task's contrast reply after the scrub (its task-id marker removed): the second candidate of a
// GREENHOUSE + ORCHARD round.
const ORCHARD_CANDIDATE = "- Steady the ladder against the trunk before you climb;  has nothing to do with it.";
const CANAL_GATE_RULE = "- Close the lower gate before you open the upper paddles.";
const CANAL_LEVEL_RULE = "- Read the water level twice before each opening.";
const ALL_SEEDS = { seedsPerTask: 4 };
const KEEP_INCUMBENT = "keep-incumbent";
const KEEP_PASSED = "keep-passed-candidate";
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const NO_DROPS = () => ({ championOnly: 0, candidateOnly: 0, both: 0 });
const bucket = (rows, causes = {}) => ({ rows, timeout_arm: 0, cap_arm: 0, infra: 0, invalid: 0, ...causes });
const repeats = (incumbent = 0, sameRound = 0, earlierRound = 0) => ({ incumbent, sameRound, earlierRound });
const TIDY_BENCH = "ADD: Keep the potting bench tidy.";
const TIDY_NOTEBOOK = "ADD: Keep a tidy notebook in the shed.";
const ORCHARD_ADD = "ADD: Steady the ladder against the trunk before you climb.";
// Proposer replies for the ranking cases: both rules at once (b = 6 on GREENHOUSE + ORCHARD), and two one-rule blocks
// of the same length in code points (b = 3 each).
const BOTH_ADD = "ADD: Mist the fern trays before noon on every rota day.\nADD: Steady the ladder against the trunk before you climb.";
const STEADY_ADD = "ADD: Steady the ladder at once.";
const STEADY_RULE = "- Steady the ladder at once.";
const MIST_ADD = "ADD: Mist the fern trays daily.";
const MIST_RULE = "- Mist the fern trays daily.";
const LEVEL_ADD = "ADD: Read the water level twice before each opening.";
const GATE_REPLACE = "REPLACE 1: Close the lower gate before you open the upper paddles.";
const CAUSES = ["timeout_arm", "cap_arm", "infra", "invalid"];
// droppedPairs has two sides: the side of the trial that produced the row. There is no "both" side.
const ROW_SIDES = ["championOnly", "candidateOnly"];
const CAP_ROUND_KEYS = ["round", "proposed", "fullyMeasured", "kept"];
// The record of the round a cap fell in: the candidates it produced to measure (a merge child included once made), how
// many of them were fully measured before the cap, and what was kept ("candidate": rank()'s first of the fully
// measured, passed ones; "incumbent": none passed, or keep-incumbent).
const capRoundOf = (round, proposed, fullyMeasured, kept) => ({ round, proposed, fullyMeasured, kept });

// droppedPairs counts each row without a verdict once, under one side and one cause: each side's causes add up to its
// rows, and the two sides add up to droppedPairs.rows.
function checkRowCounts(droppedPairs) {
  assert.deepEqual(Object.keys(droppedPairs), ["rows", ...ROW_SIDES], "no both side");
  let total = 0;
  for (const side of ROW_SIDES) {
    assert.equal(droppedPairs[side].rows, CAUSES.reduce((sum, cause) => sum + droppedPairs[side][cause], 0), side + ": one cause per row");
    total += droppedPairs[side].rows;
  }
  assert.equal(droppedPairs.rows, total, "one side per row");
}

// A cap that ends the generation: the result and the stop line carry the same capRound, in this key order, and the
// stop line is the last event.
function checkCapRound({ result, events }, expected, label) {
  assert.equal(result.stop, "cap", label);
  assert.deepEqual(result.capRound, expected, label);
  assert.deepEqual(Object.keys(result.capRound), CAP_ROUND_KEYS, label);
  const stop = events.at(-1);
  assert.deepEqual(stop, { event: "stop", stop: "cap", rounds: result.rounds, promotions: result.promotions, capRound: expected }, label);
  assert.deepEqual(Object.keys(stop), ["event", "stop", "rounds", "promotions", "capRound"], label);
  assert.ok(expected.fullyMeasured <= expected.proposed, label);
}

// No cap: neither the result nor the stop line has a capRound key.
function checkNoCapRound({ result, events }, label) {
  assert.notEqual(result.stop, "cap", label);
  assert.equal("capRound" in result, false, label);
  const stop = events.at(-1);
  assert.equal(stop.event, "stop", label);
  assert.equal("capRound" in stop, false, label);
}

function handleFor(names, options = {}) {
  return createDevStubHandle({ tasks: names.map((n) => readDevTask(DEV(n)).task), ...options });
}

async function run(names, { settings = {}, wrapTrial, wrapChat, ...stubOptions } = {}) {
  const handle = handleFor(names, stubOptions);
  const events = [];
  const result = await runGeneration({
    generation: 1,
    taskIds: names,
    incumbent: "",
    trial: wrapTrial ? wrapTrial(handle.trial) : handle.trial,
    chat: wrapChat ? wrapChat(handle.chat) : handle.chat,
    settings: { ...G1_SETTINGS, ...settings },
    log: (event) => events.push(event),
  });
  return { result, handle, events };
}

async function rowsFor(handle, pairs, block) {
  const rows = new Map();
  for (const { taskId, seed } of pairs) {
    const out = await handle.trial(taskId, seed, block);
    assert.equal(out.ok, true);
    rows.set(pairKey(taskId, seed), { recorded: out.result.recorded, transcript: out.result.transcript, feedback: out.result.feedback });
  }
  return rows;
}

const verdicts = (events) => events.filter((e) => e.event === "verdict");
const proposals = (events) => events.filter((e) => e.event === "proposal");
const promotedEvents = (events) => events.filter((e) => e.event === "promoted");

test("protocol, seeds and frozen settings", () => {
  assert.equal(G1_GENERATION_LOOP_PROTOCOL, "omega-g1-generation-loop/v3");
  assert.deepEqual([...G1_SEEDS], [5, 6, 7, 8]);
  assert.deepEqual({ ...G1_SETTINGS }, {
    tasksPerBatch: 4, seedsPerTask: 2, proposers: 2, roundBound: 8, maxEditsPerReply: 3, mergeMaxEdits: 6,
    proposerMaxTokens: 1200, mergeMaxTokens: 1500, maxFailuresShown: 3, transcriptMaxCodePoints: 4000, feedbackMaxCodePoints: 1500,
    stopWhenIncumbentHasNoFailedPair: true, onCapMidRound: KEEP_INCUMBENT,
  });
  assert.ok(Object.isFrozen(G1_SETTINGS));
  assert.deepEqual([...ON_CAP_MID_ROUND], [KEEP_INCUMBENT, KEEP_PASSED]);
  assert.deepEqual([...RECORDED_VALUES], ["pass", "fail", "timeout_arm", "cap_arm", "infra", "invalid"]);
  assert.deepEqual([...NO_DATA_CAUSES], ["timeout_arm", "cap_arm", "infra", "invalid"]);
  assert.equal(RECORDED_VALUE_REASON, "recorded-value-outside-contract");
});

test("printedSettings is every frozen value, the seeds and the chosen onCapMidRound, in a fixed order", () => {
  const expected = {
    tasksPerBatch: 4, seedsPerTask: 2, seeds: [5, 6, 7, 8], proposers: 2, roundBound: 8, maxEditsPerReply: 3, mergeMaxEdits: 6,
    proposerMaxTokens: 1200, mergeMaxTokens: 1500, maxFailuresShown: 3, transcriptMaxCodePoints: 4000, feedbackMaxCodePoints: 1500,
    stopWhenIncumbentHasNoFailedPair: true, onCapMidRound: KEEP_INCUMBENT,
  };
  assert.deepEqual(printedSettings(), expected);
  assert.equal(JSON.stringify(printedSettings()), JSON.stringify(expected));
  assert.deepEqual(printedSettings(KEEP_PASSED), { ...expected, onCapMidRound: KEEP_PASSED });
});

test("recorded values: pass and fail are verdicts, the other four are causes, and a value outside the six is none of them", () => {
  for (const value of RECORDED_VALUES) assert.equal(recordedValueOf({ recorded: value }), value);
  for (const odd of [{ recorded: "no-data" }, { recorded: "PASS" }, { recorded: null }, {}, null, undefined, "pass"]) {
    assert.equal(recordedValueOf(odd), null, JSON.stringify(odd));
  }
  assert.deepEqual(emptyDroppedPairs(), {
    rows: 0,
    championOnly: bucket(0),
    candidateOnly: bucket(0),
  });
  assert.equal(JSON.stringify(Object.keys(emptyDroppedPairs())), JSON.stringify(["rows", "championOnly", "candidateOnly"]));
  for (const side of ROW_SIDES) assert.equal(JSON.stringify(Object.keys(emptyDroppedPairs()[side])), JSON.stringify(["rows", "timeout_arm", "cap_arm", "infra", "invalid"]));
});

test("every proposer and merge prompt carries the block-rule sentence verbatim", () => {
  assert.equal(BLOCK_RULE_SENTENCE, "Do not mention names, ids or order numbers.");
  for (const kind of ["failures", "contrast", "merge"]) {
    assert.ok(SYSTEM_PROMPTS[kind].includes(BLOCK_RULE_SENTENCE), kind);
    assert.doesNotMatch(SYSTEM_PROMPTS[kind], /task_id|tau/i, kind);
  }
  const merge = buildMergeMessages(GREENHOUSE_RULE, ORCHARD_RULE, G1_SETTINGS);
  assert.equal(promptKindOf(merge), "merge");
  assert.equal(merge[0].role, "system");
  assert.equal(merge[1].role, "user");
  assert.match(merge[1].content, /Mist the fern trays/);
  assert.match(merge[1].content, /Steady the ladder/);
  assert.equal(promptKindOf([{ role: "system", content: "something else" }]), null);
});

test("the minibatch is deterministic per generation and rotates across generations", () => {
  const one = chooseMinibatch({ generation: 1, taskIds: ALL });
  assert.deepEqual(one, chooseMinibatch({ generation: 1, taskIds: [...ALL].reverse() }));
  // Recomputed outside JavaScript from the documented rule: tasks by sha256("g1-minibatch-task|<g>|<id>"),
  // seeds by sha256("g1-minibatch-seed|<g>|<id>|<seed>"), first 4 tasks, first 2 seeds, seeds ascending.
  assert.deepEqual(one.pairs, [
    { taskId: BELL, seed: 7 }, { taskId: BELL, seed: 8 },
    { taskId: GREENHOUSE, seed: 5 }, { taskId: GREENHOUSE, seed: 7 },
    { taskId: HIVE, seed: 5 }, { taskId: HIVE, seed: 6 },
    { taskId: FERRY, seed: 6 }, { taskId: FERRY, seed: 7 },
  ]);
  assert.deepEqual(one.dropped, { tasks: 2, seedsPerTask: 2 });
  const two = chooseMinibatch({ generation: 2, taskIds: ALL });
  assert.deepEqual(two.pairs, [
    { taskId: FERRY, seed: 7 }, { taskId: FERRY, seed: 8 },
    { taskId: HIVE, seed: 6 }, { taskId: HIVE, seed: 8 },
    { taskId: LIGHTHOUSE, seed: 5 }, { taskId: LIGHTHOUSE, seed: 8 },
    { taskId: BELL, seed: 5 }, { taskId: BELL, seed: 7 },
  ]);
  const three = chooseMinibatch({ generation: 3, taskIds: ALL });
  assert.notDeepEqual(three.pairs, one.pairs);
  assert.equal(new Set(one.pairs.map((p) => p.taskId)).size, 4);
  const single = chooseMinibatch({ generation: 1, taskIds: [GREENHOUSE] });
  assert.deepEqual(single.pairs, [{ taskId: GREENHOUSE, seed: 5 }, { taskId: GREENHOUSE, seed: 7 }]);
  assert.deepEqual(single.dropped, { tasks: 0, seedsPerTask: 2 });
  const wide = chooseMinibatch({ generation: 1, taskIds: [GREENHOUSE], seedsPerTask: 4 });
  assert.deepEqual(wide.pairs.map((p) => p.seed), [5, 6, 7, 8]);
});

test("pairKey pairs by task id and seed", () => {
  assert.notEqual(pairKey("a", 5), pairKey("a", 6));
  assert.notEqual(pairKey("a", 5), pairKey("a5", 5));
  assert.equal(pairKey("a", 5), pairKey("a", 5));
});

test("edit operations: ADD, REPLACE and DELETE lines, capped, the rest counted", () => {
  const parsed = parseEditOps("ADD: a\nREPLACE 2: b\nDELETE 1\n- ADD: c\n1. ADD: d\nnoise\nADD:   \nREPLACE x: y\n", 3);
  assert.deepEqual(parsed.ops, [{ op: "add", text: "a" }, { op: "replace", n: 2, text: "b" }, { op: "delete", n: 1 }]);
  assert.equal(parsed.extraOps, 2);
  assert.equal(parsed.ignoredLines, 3);
  assert.deepEqual(parseEditOps("add: \"Keep calm.\"", 3).ops, [{ op: "add", text: "Keep calm." }]);
  assert.deepEqual(parseEditOps("", 3), { ops: [], ignoredLines: 0, extraOps: 0 });
  assert.deepEqual(parseEditOps(null, 3), { ops: [], ignoredLines: 0, extraOps: 0 });
});

test("edits apply deterministically and the result is a normalized block", () => {
  const base = "- one\n- two\n- three";
  const ops = [{ op: "replace", n: 2, text: "TWO" }, { op: "delete", n: 3 }, { op: "delete", n: 2 }, { op: "delete", n: 9 }, { op: "add", text: "four" }, { op: "add", text: "One" }];
  assert.equal(applyEditOps(base, ops).block, "- one\n- TWO\n- four");
  assert.equal(applyEditOps("", [{ op: "add", text: "x task_id=q; y" }]).block, "- x  y");
  assert.equal(applyEditOps(base, []).block, base);
  assert.deepEqual(blockRules("- one\n\n  \n- two"), ["- one", "- two"]);
  assert.equal(renderNumberedRules("- one\n- two"), "1. one\n2. two");
  assert.equal(renderNumberedRules(""), "(the block is empty)");
  assert.ok(isNormalizedBlock(applyEditOps(base, [{ op: "add", text: "x".repeat(7000) }]).block));
});

test("a transcript loses its marker line and is cut in the middle when long", () => {
  assert.equal(transcriptForPrompt("task_id=dev-x;\nuser: hello\nassistant: hi", 4000).text, "user: hello\nassistant: hi");
  assert.equal(transcriptForPrompt("user: a\nassistant: b", 4000).text, "user: a\nassistant: b");
  const long = transcriptForPrompt("z".repeat(10000), 4000);
  assert.equal(long.droppedCodePoints, 6000);
  assert.ok(long.text.startsWith("z".repeat(2000) + "\n[... part left out ...]\n"));
  assert.ok(long.text.endsWith("z".repeat(2000)));
  assert.doesNotMatch(transcriptForPrompt("user: see task_id=dev-pear-unlisted; ok", 4000).text, /task_id|unlisted/);
});

test("a proposer with nothing to show sends no chat", async () => {
  const handle = handleFor([GREENHOUSE]);
  const { pairs } = chooseMinibatch({ generation: 1, taskIds: [GREENHOUSE], seedsPerTask: 4 });
  const allPass = await rowsFor(handle, pairs, GREENHOUSE_RULE);
  assert.equal(buildProposerMessages("failures", { incumbent: GREENHOUSE_RULE, rows: allPass, pairs, settings: G1_SETTINGS }), null);
  assert.equal(buildProposerMessages("contrast", { incumbent: GREENHOUSE_RULE, rows: allPass, pairs, settings: G1_SETTINGS }), null);
  const mixed = await rowsFor(handle, pairs, "");
  const failures = buildProposerMessages("failures", { incumbent: "", rows: mixed, pairs, settings: G1_SETTINGS });
  assert.equal(promptKindOf(failures), "failures");
  assert.match(failures[1].content, /Example A/);
  assert.match(failures[1].content, /mist_fern_trays: NOT done/);
  assert.doesNotMatch(failures[1].content, /task_id/);
  const contrast = buildProposerMessages("contrast", { incumbent: "", rows: mixed, pairs, settings: G1_SETTINGS });
  assert.equal(promptKindOf(contrast), "contrast");
  assert.match(contrast[1].content, /Passed conversation/);
  assert.match(contrast[1].content, /Failed conversation/);
});

test("b >= 1 with c = 0 promotes, and the shipped block is the block that was tried", async () => {
  const { result, handle, events } = await run([GREENHOUSE], { settings: ALL_SEEDS });
  assert.equal(result.incumbent, GREENHOUSE_RULE);
  assert.equal(result.promotions, 1);
  assert.equal(result.stop, "nothing-to-gain");
  assert.equal(result.rounds, 1);
  assert.ok(handle.sent.trials.some((t) => t.block === result.incumbent));
  const promoted = verdicts(events).find((v) => v.promote);
  assert.equal(promoted.verdict, "promote");
  assert.equal(promoted.b, 3);
  assert.equal(promoted.c, 0);
  assert.equal(handle.summary().trials, 8);
  assert.equal(handle.summary().chats, 2);
  for (const { messages, maxTokens } of handle.sent.chats) {
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "system");
    assert.ok(messages[0].content.includes(BLOCK_RULE_SENTENCE));
    assert.equal(messages[1].role, "user");
    assert.ok(["failures", "contrast", "merge"].includes(promptKindOf(messages)));
    assert.ok(Number.isInteger(maxTokens) && maxTokens <= 2000);
  }
  assert.deepEqual(result.droppedPairs, emptyDroppedPairs());
  assert.deepEqual(result.droppedPairComparisons, NO_DROPS());
  assert.equal(result.repeatsSkipped, 0);
  assert.deepEqual(result.repeatsSkippedByKind, repeats());
});

test("the incumbent stays when no child qualifies, and a block already measured in the generation is not measured again", async () => {
  const replyOverride = ({ kind }) => (kind === "failures" ? "ADD: Keep the potting bench tidy." : null);
  const { result, handle, events } = await run([GREENHOUSE], { settings: ALL_SEEDS, replyOverride });
  assert.equal(result.incumbent, "");
  assert.equal(result.promotions, 0);
  assert.equal(result.stop, "round-bound");
  assert.equal(result.rounds, G1_SETTINGS.roundBound);
  // The incumbent (4 trials) and the one new block (4 trials); rounds 2 to 8 propose the same block again, and it is
  // skipped without a trial.
  assert.equal(handle.summary().trials, 4 + 4);
  assert.equal(result.candidatesTried, 1);
  assert.equal(result.repeatsSkipped, G1_SETTINGS.roundBound - 1);
  assert.deepEqual(result.repeatsSkippedByKind, repeats(0, 0, G1_SETTINGS.roundBound - 1), "each is a block of an earlier round");
  assert.equal(handle.summary().chats, 2 * G1_SETTINGS.roundBound, "a repeat still costs its chat, never a trial");
  const failures = proposals(events).filter((p) => p.kind === "failures");
  assert.deepEqual(failures.map((p) => p.status), ["candidate", ...Array(G1_SETTINGS.roundBound - 1).fill("repeat")]);
  assert.equal(verdicts(events).length, 1);
  assert.ok(verdicts(events).every((v) => v.verdict === "hold" && v.b === 0 && v.c === 0));
});

test("a merge child that is a block already measured is a repeat: no trial, counted", async () => {
  // DELETE 9 names no rule of version A, so the child is version A itself, a block of this round. DELETE 1 removes
  // version A's only rule, so the child is the incumbent. A child counts once, under the first kind that fits:
  // incumbent, then sameRound, then earlierRound.
  for (const [reply, kinds] of [["DELETE 9", repeats(0, 1, 0)], ["DELETE 1", repeats(1, 0, 0)]]) {
    const replyOverride = ({ kind, scripted }) => (kind === "merge" ? reply : scripted);
    const { result, handle, events } = await run([GREENHOUSE, ORCHARD], { settings: ALL_SEEDS, replyOverride });
    const merge = events.find((e) => e.event === "merge");
    assert.deepEqual(merge, { event: "merge", round: 1, kept: false, status: "repeat" }, reply);
    assert.equal(result.repeatsSkipped, 1, reply);
    assert.deepEqual(result.repeatsSkippedByKind, kinds, reply);
    assert.equal(result.candidatesTried, 2);
    assert.equal(handle.summary().trials, 8 * 3, "the incumbent and two candidates, no child");
    assert.equal(result.incumbent, GREENHOUSE_RULE);
  }
});

test("a merge child that rebuilds a block of an earlier round is a repeat of an earlier round: counted once, never measured, and every other count is unchanged", async () => {
  // GREENHOUSE + ORCHARD, seeds 5-8 (8 pairs), the replies chosen. Round 1: the failures proposer adds a mist rule
  // (trials 9-16; it promotes, b = 3) and the contrast proposer adds the bench rule (trials 17-24; it holds, b = 0).
  // The mist rule is promoted. Round 2: the failures proposer adds a short ladder rule and the contrast proposer the
  // long one; both promote (b = 3), so a merge runs, with the shorter block (the mist rule and the short ladder rule)
  // as version A. The merge reply deletes version A's two rules and adds the bench rule, so the child is round 1's
  // bench block. It is not the incumbent (the mist rule) and no block of round 2, so the merge step's last branch
  // counts it once, under earlierRound, and nothing measures it. Round 2 promotes version A, which passes every pair,
  // and the generation stops with nothing to gain. The control is the same generation with no merge reply, so no
  // child is made.
  const TIDY_RULE = "- Keep the potting bench tidy.";
  const MIST_STEADY = MIST_RULE + "\n" + STEADY_RULE;
  const replies = (merge) => {
    const queue = { failures: [MIST_ADD, STEADY_ADD], contrast: [TIDY_BENCH, ORCHARD_ADD], merge: merge === null ? [] : [merge] };
    return ({ kind }) => (queue[kind] && queue[kind].length ? queue[kind].shift() : null);
  };
  const repeat = await run([GREENHOUSE, ORCHARD], { settings: ALL_SEEDS, replyOverride: replies("DELETE 1\nDELETE 2\n" + TIDY_BENCH) });
  const control = await run([GREENHOUSE, ORCHARD], { settings: ALL_SEEDS, replyOverride: replies(null) });
  // What reaches the merge step, in both runs: four candidates; round 1's bench block measured and not promoted; both
  // candidates of round 2 passed.
  for (const { events } of [repeat, control]) {
    assert.deepEqual(proposals(events).map((p) => [p.round, p.kind, p.status]), [
      [1, "failures", "candidate"], [1, "contrast", "candidate"], [2, "failures", "candidate"], [2, "contrast", "candidate"],
    ]);
    assert.deepEqual(verdicts(events).map((v) => [v.round, v.kind, v.verdict, v.b, v.c]), [
      [1, "failures", "promote", 3, 0], [1, "contrast", "hold", 0, 0], [2, "failures", "promote", 3, 0], [2, "contrast", "promote", 3, 0],
    ]);
    assert.deepEqual(promotedEvents(events).map((e) => [e.round, e.kind, e.blockSha256]), [[1, "failures", sha256(MIST_RULE)], [2, "failures", sha256(MIST_STEADY)]]);
  }
  // The child is round 1's bench block: one repeat, of an earlier round, and no trial for it.
  const { result, handle, events } = repeat;
  assert.deepEqual(events.find((e) => e.event === "merge"), { event: "merge", round: 2, kept: false, status: "repeat" });
  assert.deepEqual(result.repeatsSkippedByKind, repeats(0, 0, 1));
  assert.equal(result.repeatsSkipped, 1);
  assert.equal(handle.summary().trials, 40, "the incumbent and four candidates, 8 trials each, and none for the child");
  assert.equal(handle.summary().chats, 5);
  assert.equal(result.candidatesTried, 4);
  assert.deepEqual(handle.sent.trials.flatMap((t, i) => (t.block === TIDY_RULE ? [i + 1] : [])), [17, 18, 19, 20, 21, 22, 23, 24], "the bench block was measured in round 1 only");
  assert.equal(result.stop, "nothing-to-gain");
  assert.equal(result.rounds, 2);
  assert.equal(result.promotions, 2);
  assert.equal(result.incumbent, MIST_STEADY);
  assert.deepEqual(result.droppedPairs, emptyDroppedPairs());
  assert.deepEqual(result.droppedPairComparisons, NO_DROPS());
  checkNoCapRound(repeat, "earlierRound merge child");
  // Every other count is unchanged: against the control, only the repeat counts and the merge line's status differ.
  assert.deepEqual(control.events.find((e) => e.event === "merge"), { event: "merge", round: 2, kept: false, status: "no-child" });
  assert.deepEqual(control.result.repeatsSkippedByKind, repeats());
  assert.equal(control.result.repeatsSkipped, 0);
  for (const key of ["incumbent", "stop", "error", "rounds", "promotions", "candidatesTried", "droppedPairs", "droppedPairComparisons"]) {
    assert.deepEqual(result[key], control.result[key], key);
  }
  assert.deepEqual(handle.sent.trials, control.handle.sent.trials, "the same trials in the same order");
  assert.deepEqual(handle.sent.chats, control.handle.sent.chats, "the same chats in the same order");
  const withoutMerge = (list) => list.filter((e) => e.event !== "merge");
  assert.deepEqual(withoutMerge(events), withoutMerge(control.events));
});

test("repeatsSkipped is the sum of three counts: the incumbent, a block of the same round, a block of an earlier round", async () => {
  // GREENHOUSE, seeds 5-8, two rounds. Round 1: the failures proposer adds the bench rule (a candidate, measured; it
  // holds) and the contrast proposer adds the same rule (sameRound). Round 2: the failures proposer adds it again
  // (earlierRound) and the contrast proposer names no rule of the block, which leaves the incumbent (incumbent).
  const script = { failures: [TIDY_BENCH, TIDY_BENCH], contrast: [TIDY_BENCH, "DELETE 9"], merge: [] };
  const replyOverride = ({ kind }) => (script[kind] && script[kind].length ? script[kind].shift() : null);
  const { result, handle, events } = await run([GREENHOUSE], { settings: { ...ALL_SEEDS, roundBound: 2 }, replyOverride });
  assert.deepEqual(proposals(events).map((p) => [p.round, p.kind, p.status]), [
    [1, "failures", "candidate"], [1, "contrast", "duplicate"], [2, "failures", "repeat"], [2, "contrast", "no-change"],
  ]);
  assert.deepEqual(result.repeatsSkippedByKind, repeats(1, 1, 1));
  assert.equal(result.repeatsSkipped, 3);
  assert.equal(result.candidatesTried, 1);
  assert.equal(handle.summary().trials, 4 + 4);
  assert.equal(handle.summary().chats, 4);
  assert.equal(result.incumbent, "");
  assert.equal(result.stop, "round-bound");
});

test("a regression trap (c >= 1) is rejected even with new solves", async () => {
  const { result, events } = await run([BELL], { settings: ALL_SEEDS });
  assert.equal(result.incumbent, "");
  assert.equal(result.promotions, 0);
  const rejected = verdicts(events).find((v) => v.verdict === "reject-regression");
  assert.ok(rejected);
  assert.equal(rejected.b, 2);
  assert.equal(rejected.c, 2);
});

test("no-data pairs are dropped from both sides and counted by side", async () => {
  const { result, events } = await run([FERRY], { settings: ALL_SEEDS });
  assert.equal(result.incumbent, "- Check the ferry rope before the first crossing.");
  assert.equal(result.promotions, 1);
  const verdict = verdicts(events).find((v) => v.promote);
  assert.equal(verdict.b, 1);
  assert.equal(verdict.c, 0);
  assert.equal(verdict.paired, 1);
  assert.deepEqual(verdict.dropped, { championOnly: 1, candidateOnly: 1, both: 1 });
  // One comparison; every row without a verdict here is infra. Seed 5 lacks a verdict on the incumbent's side, seed 6
  // on the candidate's, seed 7 on both. A row goes under the side of the trial that produced it: seed 5's row and seed
  // 7's incumbent row came from the incumbent's trials (championOnly), seed 6's row and seed 7's candidate row from the
  // candidate's (candidateOnly). Seed 7 is two rows, one under each side, and one dropped pair (both) in
  // droppedPairComparisons.
  assert.deepEqual(result.droppedPairs, {
    rows: 4,
    championOnly: bucket(2, { infra: 2 }),
    candidateOnly: bucket(2, { infra: 2 }),
  });
  checkRowCounts(result.droppedPairs);
  assert.deepEqual(result.droppedPairComparisons, { championOnly: 1, candidateOnly: 1, both: 1 });
});

test("a no-data row keeps its cause; droppedPairs counts each row without a verdict once, under the side of the trial that produced it, over candidate-against-incumbent comparisons, droppedPairComparisons every comparison", async () => {
  // CANAL, seeds 5-8. Incumbent: 5 timeout_arm, 6 infra, 7 fail, 8 pass. The first candidate (the gate rule): 5 pass,
  // 6 cap_arm, 7 pass, 8 pass. The second (the level rule): 5 fail, 6 invalid, 7 pass, 8 timeout_arm. Both promote,
  // so a merge runs. The level rule is shorter, so it ranks first and is the merge's version A; the gate rule is
  // version B. The child (the level rule, then the gate rule): 5 pass, 6 cap_arm, 7 pass, 8 timeout_arm. It beats
  // version A and the incumbent but not version B, so it is discarded, and the level rule is promoted.
  const { result, handle, events } = await run([CANAL], { settings: { ...ALL_SEEDS, roundBound: 1 } });
  assert.equal(result.incumbent, CANAL_LEVEL_RULE);
  assert.equal(result.promotions, 1);
  assert.equal(result.stop, "round-bound");
  assert.equal(handle.summary().trials, 16);
  assert.deepEqual(verdicts(events).map((v) => [v.kind, v.verdict, v.b, v.c, v.paired, v.dropped]), [
    ["failures", "promote", 1, 0, 2, { championOnly: 1, candidateOnly: 0, both: 1 }],
    ["contrast", "promote", 1, 0, 1, { championOnly: 1, candidateOnly: 1, both: 1 }],
  ]);
  const merge = events.find((e) => e.event === "merge");
  assert.equal(merge.kept, false);
  assert.deepEqual(merge.versusParentA.dropped, { championOnly: 0, candidateOnly: 0, both: 2 });
  assert.deepEqual(merge.versusParentB.dropped, { championOnly: 0, candidateOnly: 1, both: 1 });
  assert.deepEqual(merge.versusIncumbent.dropped, { championOnly: 1, candidateOnly: 1, both: 1 });
  // Each row without a verdict counts once, with its own value as the cause, under the side of the trial that produced
  // it: the incumbent's trials give championOnly, a candidate's (the merge child's included) candidateOnly. The
  // incumbent's rows: seed 5 timeout_arm (it drops the pair three times and counts once) and seed 6 infra, two rows,
  // championOnly. The candidates' rows: the gate rule's seed-6 cap_arm, the level rule's seed-6 invalid and seed-8
  // timeout_arm, the child's seed-6 cap_arm and seed-8 timeout_arm, five rows, candidateOnly. Against version A (the
  // level rule), seed 8 is a both-sides drop, but a comparison with a parent is not a candidate-against-incumbent
  // comparison, so it counts only in droppedPairComparisons.
  assert.deepEqual(result.droppedPairs, {
    rows: 7,
    championOnly: bucket(2, { timeout_arm: 1, infra: 1 }),
    candidateOnly: bucket(5, { timeout_arm: 2, cap_arm: 2, invalid: 1 }),
  });
  checkRowCounts(result.droppedPairs);
  assert.deepEqual(result.droppedPairComparisons, { championOnly: 3, candidateOnly: 3, both: 6 });
});

test("droppedPairs counts each row without a verdict once, under the side of the trial that produced it: a promoted candidate's timeout_arm row that becomes the next round's incumbent row counts once, candidateOnly", async () => {
  // CANAL, seeds 5-8; the failures proposer's replies are chosen and the contrast proposer gets no reply. Round 1: the
  // level rule (5 fail, 6 invalid, 7 pass, 8 timeout_arm) against the empty block (5 timeout_arm, 6 infra, 7 fail,
  // 8 pass) promotes with b = 1, c = 0. Its seed-8 row (trial 8) has no verdict and drops seed 8 as candidateOnly.
  // Round 2: the gate rule (5 pass, 6 cap_arm, 7 pass, 8 pass) against the level rule promotes with b = 1, c = 0. The
  // same seed-8 row is now the incumbent's and drops seed 8 as championOnly. It is one row, produced by a candidate's
  // trial (trial 8, the level rule's), so it counts once, candidateOnly, timeout_arm. The rows without a verdict:
  // trials 1 (timeout_arm) and 2 (infra), the empty block's, championOnly; trials 6 (invalid) and 8 (timeout_arm), the
  // level rule's, and trial 10 (cap_arm), the gate rule's, candidateOnly.
  const script = { failures: [LEVEL_ADD, GATE_REPLACE], contrast: [], merge: [] };
  const replyOverride = ({ kind }) => (script[kind] && script[kind].length ? script[kind].shift() : null);
  const { result, handle, events } = await run([CANAL], { settings: ALL_SEEDS, replyOverride });
  assert.equal(result.stop, "nothing-to-gain");
  assert.equal(result.rounds, 2);
  assert.equal(result.promotions, 2);
  assert.equal(result.incumbent, CANAL_GATE_RULE);
  assert.equal(handle.summary().trials, 12);
  assert.equal(handle.summary().chats, 4);
  assert.deepEqual(promotedEvents(events).map((e) => [e.round, e.blockSha256]), [[1, sha256(CANAL_LEVEL_RULE)], [2, sha256(CANAL_GATE_RULE)]]);
  assert.deepEqual(verdicts(events).map((v) => [v.round, v.verdict, v.b, v.c, v.paired, v.dropped]), [
    [1, "promote", 1, 0, 1, { championOnly: 1, candidateOnly: 1, both: 1 }],
    [2, "promote", 1, 0, 2, { championOnly: 1, candidateOnly: 0, both: 1 }],
  ]);
  const row = handle.sent.trials[7];
  assert.deepEqual([row.taskId, row.seed, row.block], [CANAL, 8, CANAL_LEVEL_RULE], "trial 8 is the level rule's seed-8 row");
  assert.deepEqual(result.droppedPairs, {
    rows: 5,
    championOnly: bucket(2, { timeout_arm: 1, infra: 1 }),
    candidateOnly: bucket(3, { timeout_arm: 1, cap_arm: 1, invalid: 1 }),
  });
  assert.equal(result.droppedPairs.championOnly.timeout_arm, 1, "trial 8 is not counted again as round 2's incumbent row: the one championOnly timeout_arm is trial 1's");
  assert.equal(result.droppedPairs.candidateOnly.timeout_arm, 1, "trial 8 counts once, under the side of the trial that produced it");
  assert.equal(CAUSES.reduce((sum, cause) => sum + ROW_SIDES.reduce((s, side) => s + result.droppedPairs[side][cause], 0), 0), 5, "five rows without a verdict: trials 1, 2, 6, 8 and 10");
  checkRowCounts(result.droppedPairs);
  assert.deepEqual(result.droppedPairComparisons, { championOnly: 2, candidateOnly: 1, both: 2 });
});

test("pairedVerdict reports each dropped pair with the cause on each side", async () => {
  const handle = handleFor([CANAL]);
  const pairs = G1_SEEDS.map((seed) => ({ taskId: CANAL, seed }));
  const incumbent = await rowsFor(handle, pairs, "");
  const candidate = await rowsFor(handle, pairs, CANAL_LEVEL_RULE);
  assert.deepEqual([...incumbent.values()].map((r) => r.recorded), ["timeout_arm", "infra", "fail", "pass"]);
  assert.deepEqual([...candidate.values()].map((r) => r.recorded), ["fail", "invalid", "pass", "timeout_arm"]);
  const verdict = pairedVerdict(incumbent, candidate);
  assert.deepEqual(verdict.drops, [
    { key: pairKey(CANAL, 5), championCause: "timeout_arm", candidateCause: null },
    { key: pairKey(CANAL, 6), championCause: "infra", candidateCause: "invalid" },
    { key: pairKey(CANAL, 8), championCause: null, candidateCause: "timeout_arm" },
  ]);
  assert.deepEqual(verdict.dropped, { championOnly: 1, candidateOnly: 1, both: 1 });
  // pairedVerdict on its own: a row without one of the six values, or no row at all, is a no-data row with the cause
  // invalid. The loop never builds such a row: it stops on a recorded value outside the six.
  const k8 = pairKey(CANAL, 8);
  const passed = new Map([[k8, incumbent.get(k8)]]);
  assert.deepEqual(pairedVerdict(passed, new Map([[k8, { recorded: "skipped" }]])).drops, [{ key: k8, championCause: null, candidateCause: "invalid" }]);
  assert.deepEqual(pairedVerdict(passed, new Map()).drops, [{ key: k8, championCause: null, candidateCause: "invalid" }]);
  assert.deepEqual(pairedVerdict(new Map(), new Map()).drops, []);
});

test("a recorded value outside the six, or none, stops the generation at once: nothing is counted as invalid", async () => {
  const variants = [
    ["drifted-value-xyz", (result) => ({ ...result, recorded: "drifted-value-xyz" }), "a trial result's recorded value is not one of the six"],
    ["PASS", (result) => ({ ...result, recorded: "PASS" }), "a trial result's recorded value is not one of the six"],
    ["null", (result) => ({ ...result, recorded: null }), "a trial result has no recorded value"],
    ["absent", ({ recorded, ...rest }) => (void recorded, rest), "a trial result has no recorded value"],
  ];
  for (const [label, change, message] of variants) {
    const wrapTrial = (inner) => {
      let n = 0;
      return async (...args) => {
        const out = await inner(...args);
        n += 1;
        return n === 3 && out.ok ? { ok: true, result: change(out.result) } : out;
      };
    };
    const { result, handle, events } = await run([GREENHOUSE], { settings: ALL_SEEDS, wrapTrial });
    assert.equal(result.stop, "error", label);
    assert.equal(result.error.reason, RECORDED_VALUE_REASON, label);
    assert.equal(result.error.message, message, label);
    assert.equal(handle.summary().trials, 3, label);
    assert.equal(handle.summary().chats, 0, label);
    assert.equal(result.incumbent, "", label);
    assert.equal(result.rounds, 0, label);
    assert.deepEqual(result.droppedPairs, emptyDroppedPairs(), label);
    assert.deepEqual(result.repeatsSkippedByKind, repeats(), label);
    assert.deepEqual(events.at(-1), { event: "stop", stop: "error", rounds: 0, promotions: 0, reason: RECORDED_VALUE_REASON, message }, label);
    assert.ok(!JSON.stringify(events).includes("drifted-value-xyz"), "the value is never logged");
  }
});

test("candidate-only evidence cannot promote", async () => {
  const handle = handleFor([FERRY]);
  const pairs = [{ taskId: FERRY, seed: 5 }, { taskId: FERRY, seed: 7 }];
  const champion = await rowsFor(handle, pairs, "");
  const candidate = await rowsFor(handle, pairs, "- Check the ferry rope before the first crossing.");
  assert.equal(candidate.get(pairKey(FERRY, 5)).recorded, "pass");
  const verdict = pairedVerdict(champion, candidate);
  assert.equal(verdict.promote, false);
  assert.equal(verdict.verdict, "insufficient");
  assert.equal(verdict.paired, 0);
  assert.deepEqual(verdict.dropped, { championOnly: 1, candidateOnly: 0, both: 1 });
  assert.equal(pairedVerdict(new Map(), new Map()).promote, false);
});

test("a merge child is kept only if it beats both parents", async () => {
  const { result, events } = await run([GREENHOUSE, ORCHARD], { settings: ALL_SEEDS });
  assert.equal(result.incumbent, GREENHOUSE_RULE + "\n" + ORCHARD_RULE);
  assert.equal(result.promotions, 1);
  const merge = events.find((e) => e.event === "merge");
  assert.equal(merge.kept, true);
  assert.equal(merge.versusIncumbent.b, 6);
  assert.equal(merge.versusParentA.promote, true);
  assert.equal(merge.versusParentB.promote, true);
});

test("a merge child that does not beat both parents is discarded and the better parent wins", async () => {
  const replyOverride = ({ kind, scripted }) => (kind === "merge" ? "ADD: Keep a tidy notebook in the shed." : scripted);
  const { result, events } = await run([GREENHOUSE, ORCHARD], { settings: ALL_SEEDS, replyOverride });
  const merge = events.find((e) => e.event === "merge");
  assert.equal(merge.kept, false);
  assert.equal(result.incumbent, GREENHOUSE_RULE);
});

test("a cap error mid-round returns the incumbent, not the half-run candidate, under both values", async () => {
  for (const onCapMidRound of ON_CAP_MID_ROUND) {
    const out = await run([GREENHOUSE], { settings: { ...ALL_SEEDS, onCapMidRound }, capAfterTrials: 5 });
    const { result, handle } = out;
    assert.equal(result.stop, "cap", onCapMidRound);
    assert.equal(result.incumbent, "", onCapMidRound);
    assert.equal(result.promotions, 0, onCapMidRound);
    assert.equal(handle.summary().trials, 5);
    assert.equal(handle.sent.trials[4].block, GREENHOUSE_RULE);
    assert.equal(handle.summary().capped, true);
    // Round 1 produced one candidate to measure (the contrast proposer's block is no candidate here), none was fully
    // measured, and the incumbent stands.
    checkCapRound(out, capRoundOf(1, 1, 0, "incumbent"), onCapMidRound);
  }
});

// GREENHOUSE + ORCHARD, seeds 5-8: 8 pairs. Trials 1-8 measure the incumbent, 9-16 the first candidate (the greenhouse
// rule, from the failures proposer), 17-24 the second (the orchard rule, from the contrast proposer), and 25-32 the
// merge child. Both candidates pass the rule against the incumbent (b = 3, c = 0).
test("a cap during the second candidate keeps the first passed candidate under keep-passed-candidate, and the incumbent under keep-incumbent", async () => {
  const kept = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_PASSED }, capAfterTrials: 20 });
  assert.equal(kept.result.stop, "cap");
  assert.equal(kept.handle.summary().trials, 20);
  assert.equal(kept.handle.sent.trials[16].block, ORCHARD_CANDIDATE, "the second candidate was half run");
  assert.equal(kept.result.incumbent, GREENHOUSE_RULE);
  assert.equal(kept.result.promotions, 1);
  const promoted = promotedEvents(kept.events);
  assert.equal(promoted.length, 1);
  assert.deepEqual(promoted[0], { event: "promoted", round: 1, kind: "failures", b: 3, codePoints: codePointLength(GREENHOUSE_RULE), blockSha256: sha256(GREENHOUSE_RULE), onCap: KEEP_PASSED });
  checkCapRound(kept, capRoundOf(1, 2, 1, "candidate"), KEEP_PASSED);
  const stays = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_INCUMBENT }, capAfterTrials: 20 });
  assert.equal(stays.result.stop, "cap");
  assert.equal(stays.handle.summary().trials, 20);
  assert.equal(stays.result.incumbent, "");
  assert.equal(stays.result.promotions, 0);
  assert.equal(promotedEvents(stays.events).length, 0);
  checkCapRound(stays, capRoundOf(1, 2, 1, "incumbent"), KEEP_INCUMBENT);
});

test("a cap with no passed candidate keeps the incumbent under both values", async () => {
  // The first candidate is fully measured and holds (b = 0); the cap falls inside the second.
  const replyOverride = ({ kind, scripted }) => (kind === "failures" ? "ADD: Keep the potting bench tidy." : scripted);
  for (const onCapMidRound of ON_CAP_MID_ROUND) {
    const out = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound }, capAfterTrials: 20, replyOverride });
    const { result, handle, events } = out;
    assert.equal(result.stop, "cap", onCapMidRound);
    assert.equal(handle.summary().trials, 20);
    assert.deepEqual(verdicts(events).map((v) => v.verdict), ["hold"], onCapMidRound);
    assert.equal(result.incumbent, "", onCapMidRound);
    assert.equal(result.promotions, 0, onCapMidRound);
    // One candidate fully measured, and it did not pass: the incumbent is kept under both values.
    checkCapRound(out, capRoundOf(1, 2, 1, "incumbent"), onCapMidRound);
  }
  // A cap inside the first measurement of the incumbent: no round has started, so the record names round 0.
  for (const onCapMidRound of ON_CAP_MID_ROUND) {
    const out = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound }, capAfterTrials: 3 });
    const { result, handle } = out;
    assert.equal(result.stop, "cap");
    assert.equal(result.rounds, 0);
    assert.equal(handle.summary().trials, 3);
    assert.equal(result.incumbent, "", onCapMidRound);
    checkCapRound(out, capRoundOf(0, 0, 0, "incumbent"), onCapMidRound);
  }
});

// Rank-first: when a cap ends a round, keep-passed-candidate keeps, among the
// round's candidates that were fully measured and passed, the first by rank(), the loop's own ranking with its own
// tie-break, the one it promotes with at the end of a round and picks the merge parents with: more new solves (b)
// first, then fewer code points, then proposal order (the failures proposer, then the contrast proposer, then a kept
// merge child). If no candidate of the round passed, the block held before the round stays. Nothing else is kept.
// The generation's record says, in plain fields, what the cap cut short (capRound): the round, the candidates it
// produced to measure (a merge child included once made), how many were fully measured before the cap, and whether
// the kept block is a candidate (chosen among the fully measured ones only) or the incumbent.
test("keep-passed-candidate keeps rank()'s first passed candidate of the capped round (b, then fewer code points, then proposal order): a cap before any candidate is fully measured, between two measured candidates, and after the last; capRound says how many were proposed and fully measured, and what was kept", async () => {
  // GREENHOUSE + ORCHARD, seeds 5-8, the scripted replies (as above). Both candidates pass with b = 3. b ties, and the
  // greenhouse rule has fewer code points than the orchard candidate, so rank() puts the greenhouse rule first; the
  // orchard candidate is the one measured last.
  assert.ok(codePointLength(GREENHOUSE_RULE) < codePointLength(ORCHARD_CANDIDATE), "rank()'s second key breaks the tie on b");
  const greenhouseLine = { event: "promoted", round: 1, kind: "failures", b: 3, codePoints: codePointLength(GREENHOUSE_RULE), blockSha256: sha256(GREENHOUSE_RULE), onCap: KEEP_PASSED };
  const capped = async (label, stub, onCapMidRound = KEEP_PASSED) => {
    const out = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound }, ...stub });
    assert.equal(out.result.stop, "cap", label);
    assert.equal(out.result.rounds, 1, label);
    return { ...out, promoted: promotedEvents(out.events) };
  };

  // 1. Before any candidate of the round is fully measured: the cap falls inside the greenhouse rule (trial 13).
  const before = await capped("before", { capAfterTrials: 12 });
  assert.equal(before.handle.summary().trials, 12);
  assert.equal(before.handle.sent.trials[8].block, GREENHOUSE_RULE, "the first candidate was half run");
  assert.deepEqual(verdicts(before.events), []);
  assert.equal(before.result.incumbent, "", "the block held before the round");
  assert.equal(before.result.promotions, 0);
  assert.deepEqual(before.promoted, []);
  // Two candidates were produced to measure, none was fully measured: the incumbent is kept.
  checkCapRound(before, capRoundOf(1, 2, 0, "incumbent"), "before");

  // 1b. Before any candidate is fully measured, earlier still: the cap falls in the contrast proposer's chat (chat 2).
  // The failures proposer's candidate was produced; the contrast proposer produced none.
  const inChat = await capped("before, in the contrast chat", { capAfterChats: 1 });
  assert.equal(inChat.handle.summary().trials, 8);
  assert.equal(inChat.handle.summary().chats, 1);
  assert.equal(inChat.result.incumbent, "");
  assert.deepEqual(inChat.promoted, []);
  checkCapRound(inChat, capRoundOf(1, 1, 0, "incumbent"), "before, in the contrast chat");

  // 2. Between two measured candidates: the greenhouse rule was fully measured and passed; the cap falls inside the
  // orchard candidate (trial 21). It is the only candidate fully measured, so it is kept.
  const between = await capped("between", { capAfterTrials: 20 });
  assert.equal(between.handle.summary().trials, 20);
  assert.equal(between.handle.sent.trials[16].block, ORCHARD_CANDIDATE, "the second candidate was half run");
  assert.deepEqual(verdicts(between.events).map((v) => [v.kind, v.verdict, v.b]), [["failures", "promote", 3]]);
  assert.equal(between.result.incumbent, GREENHOUSE_RULE);
  assert.equal(between.result.promotions, 1);
  assert.deepEqual(between.promoted, [greenhouseLine]);
  // Two produced, one fully measured: the kept block is a candidate, chosen among the one fully measured.
  checkCapRound(between, capRoundOf(1, 2, 1, "candidate"), "between");

  // 3. After the last: both candidates were fully measured and passed; the cap falls in the merge chat (chat 3) or
  // inside the merge child (trial 29), which is never kept half run. Once the child is made it counts as produced.
  for (const [label, stub, trials, chats, record] of [
    ["after the last, in the merge chat", { capAfterChats: 2 }, 24, 2, capRoundOf(1, 2, 2, "candidate")],
    ["after the last, inside the merge child", { capAfterTrials: 28 }, 28, 3, capRoundOf(1, 3, 2, "candidate")],
  ]) {
    const after = await capped(label, stub);
    assert.equal(after.handle.summary().trials, trials, label);
    assert.equal(after.handle.summary().chats, chats, label);
    assert.deepEqual(verdicts(after.events).map((v) => [v.kind, v.verdict, v.b]), [["failures", "promote", 3], ["contrast", "promote", 3]], label);
    if (stub.capAfterTrials) assert.ok(after.handle.sent.trials[24].block.includes("Mist the fern trays") && after.handle.sent.trials[24].block.includes("Steady the ladder"), "the child was half run");
    // Both passed, and the kept artifact is the same as between the two: rank()'s first, not the candidate measured last.
    assert.equal(after.result.incumbent, between.result.incumbent, label);
    assert.notEqual(after.result.incumbent, ORCHARD_CANDIDATE, label);
    assert.equal(after.result.promotions, 1, label);
    assert.deepEqual(after.promoted, between.promoted, label);
    checkCapRound(after, record, label);
  }

  // One request after the round: with a merge child that is discarded, the round ends and promotes rank()'s first, the
  // same greenhouse rule, and a cap in round 2's first chat (chat 4) finds it as the incumbent; no onCap line. Round 2
  // had produced nothing when the cap fell.
  const merge = ({ kind, scripted }) => (kind === "merge" ? TIDY_NOTEBOOK : scripted);
  const later = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_PASSED }, replyOverride: merge, capAfterChats: 3 });
  assert.equal(later.result.stop, "cap");
  assert.equal(later.result.rounds, 2);
  assert.equal(later.result.incumbent, between.result.incumbent);
  assert.deepEqual(promotedEvents(later.events).map((e) => [e.round, e.kind, e.blockSha256, "onCap" in e]), [[1, "failures", sha256(GREENHOUSE_RULE), false]]);
  checkCapRound(later, capRoundOf(2, 0, 0, "incumbent"), "later");

  // Under keep-incumbent the same three caps keep the empty block; the counts are the same, and kept is the incumbent.
  for (const [label, stub, record] of [
    ["before", { capAfterTrials: 12 }, capRoundOf(1, 2, 0, "incumbent")],
    ["between", { capAfterTrials: 20 }, capRoundOf(1, 2, 1, "incumbent")],
    ["after the last", { capAfterChats: 2 }, capRoundOf(1, 2, 2, "incumbent")],
  ]) {
    const stays = await capped(label, stub, KEEP_INCUMBENT);
    assert.equal(stays.result.incumbent, "", label);
    assert.deepEqual(stays.promoted, [], label);
    checkCapRound(stays, record, label);
  }
});

test("keep-passed-candidate takes rank()'s first, not the first measured: a later candidate with more new solves, or an earlier proposer on a full tie; capRound says how many were fully measured", async () => {
  // GREENHOUSE + ORCHARD, seeds 5-8, the proposer replies chosen; trials 17-24 measure the second candidate.
  // (b) The failures proposer adds the orchard rule (b = 3); the contrast proposer adds both rules (b = 6), so the
  // candidate measured second is first by rank(). A cap between the two keeps the first: it is the only one fully
  // measured, and the second is not kept half run. A cap in the merge chat keeps the second.
  // (proposal order) The failures proposer adds "Steady the ladder at once." and the contrast proposer "Mist the fern
  // trays daily.": b ties at 3 and the two blocks have the same number of code points, so rank()'s last key, proposal
  // order, decides for the failures proposer's block, and the block measured last is not kept.
  // In both cases the record of the capped round tells the two positions apart: between the two, one of two produced
  // candidates was fully measured; after the last, both were. The kept block is a candidate in both, chosen among the
  // fully measured ones only.
  assert.equal(codePointLength(STEADY_RULE), codePointLength(MIST_RULE));
  const BOTH_RULES = GREENHOUSE_RULE + "\n" + ORCHARD_RULE;
  for (const [label, replies, first, second, keptAfter, keptKind, keptB, secondB] of [
    ["b decides", { failures: ORCHARD_ADD, contrast: BOTH_ADD }, ORCHARD_RULE, BOTH_RULES, BOTH_RULES, "contrast", 6, 6],
    ["proposal order decides", { failures: STEADY_ADD, contrast: MIST_ADD }, STEADY_RULE, MIST_RULE, STEADY_RULE, "failures", 3, 3],
  ]) {
    const replyOverride = ({ kind, scripted }) => (kind in replies ? replies[kind] : scripted);
    const between = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_PASSED }, replyOverride, capAfterTrials: 20 });
    assert.equal(between.result.stop, "cap", label);
    assert.equal(between.handle.sent.trials[8].block, first, label);
    assert.equal(between.handle.sent.trials[16].block, second, label);
    assert.deepEqual(verdicts(between.events).map((v) => [v.kind, v.verdict, v.b]), [["failures", "promote", 3]], label);
    assert.equal(between.result.incumbent, first, label);
    assert.deepEqual(promotedEvents(between.events).map((e) => [e.round, e.kind, e.b, e.blockSha256, e.onCap]), [[1, "failures", 3, sha256(first), KEEP_PASSED]], label);
    checkCapRound(between, capRoundOf(1, 2, 1, "candidate"), label + ", between");
    const after = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_PASSED }, replyOverride, capAfterChats: 2 });
    assert.equal(after.result.stop, "cap", label);
    assert.equal(after.handle.summary().trials, 24, label);
    assert.deepEqual(verdicts(after.events).map((v) => [v.kind, v.verdict, v.b]), [["failures", "promote", 3], ["contrast", "promote", secondB]], label);
    assert.equal(after.result.incumbent, keptAfter, label);
    assert.equal(after.result.promotions, 1, label);
    assert.deepEqual(promotedEvents(after.events).map((e) => [e.round, e.kind, e.b, e.codePoints, e.blockSha256, e.onCap]), [[1, keptKind, keptB, codePointLength(keptAfter), sha256(keptAfter), KEEP_PASSED]], label);
    checkCapRound(after, capRoundOf(1, 2, 2, "candidate"), label + ", after the last");
  }
});

test("a cap in round 2 keeps the round-2 incumbent under keep-passed-candidate: nothing passed in round 1 is carried over", async () => {
  // GREENHOUSE + ORCHARD, seeds 5-8, the merge reply overridden. Round 1: both candidates pass (b = 3); the merge child
  // (the greenhouse rule and a notebook rule) beats the incumbent but not the orchard candidate, so it is discarded;
  // the greenhouse rule is promoted (trials 1-32, chats 1-3). Round 2 starts with nothing passed. A cap in its first
  // chat (chat 4), or inside its one candidate (the greenhouse and orchard rules, trials 33-40, capped at trial 36),
  // keeps the greenhouse rule and writes no onCap line. Were the per-round reset of the round's passed candidates gone,
  // round 1's would be kept again at the cap: a second promoted line with onCap and two promotions. The record of the
  // capped round counts round 2 only: nothing produced, or one candidate produced and none fully measured.
  const merge = ({ kind, scripted }) => (kind === "merge" ? TIDY_NOTEBOOK : scripted);
  const roundTwoCandidate = ({ kind, scripted }) => (kind === "merge" ? TIDY_NOTEBOOK : kind === "failures" && scripted === null ? ORCHARD_ADD : scripted);
  for (const [label, stub, trials, chats, record] of [
    ["cap in round 2's first chat", { replyOverride: merge, capAfterChats: 3 }, 32, 3, capRoundOf(2, 0, 0, "incumbent")],
    ["cap inside round 2's candidate", { replyOverride: roundTwoCandidate, capAfterTrials: 35 }, 35, 5, capRoundOf(2, 1, 0, "incumbent")],
  ]) {
    const out = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_PASSED }, ...stub });
    const { result, handle, events } = out;
    checkCapRound(out, record, label);
    assert.equal(result.stop, "cap", label);
    assert.equal(result.rounds, 2, label);
    assert.equal(handle.summary().trials, trials, label);
    assert.equal(handle.summary().chats, chats, label);
    const discarded = events.find((e) => e.event === "merge");
    assert.equal(discarded.kept, false, label);
    assert.equal(discarded.versusIncumbent.promote, true, "the child beat the incumbent and was still discarded");
    assert.equal(result.incumbent, GREENHOUSE_RULE, label);
    assert.equal(result.promotions, 1, label);
    const promoted = promotedEvents(events);
    assert.equal(promoted.length, 1, label);
    assert.equal(promoted[0].round, 1, label);
    assert.equal("onCap" in promoted[0], false, label);
    if (stub.capAfterTrials) assert.equal(handle.sent.trials[32].block, GREENHOUSE_RULE + "\n" + ORCHARD_RULE, "round 2's candidate was half run");
  }
});

test("without a cap, keep-passed-candidate and keep-incumbent give the same generation, and there is no capRound", async () => {
  for (const names of [[GREENHOUSE, ORCHARD], [CANAL], [BELL], [FERRY]]) {
    const a = await run(names, { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_INCUMBENT } });
    const b = await run(names, { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_PASSED } });
    assert.notEqual(a.result.stop, "cap");
    assert.deepEqual(b.result, a.result, names.join(","));
    assert.deepEqual(b.events, a.events, names.join(","));
    assert.deepEqual(b.handle.sent, a.handle.sent, names.join(","));
    checkNoCapRound(a, names.join(",") + " " + KEEP_INCUMBENT);
    checkNoCapRound(b, names.join(",") + " " + KEEP_PASSED);
  }
});

test("a refusal mid-round keeps the incumbent under keep-passed-candidate too, and a refusal is no cap: no capRound", async () => {
  const wrapTrial = (inner) => { let n = 0; return async (...args) => (++n === 20 ? { ok: false, error: "refused" } : inner(...args)); };
  const out = await run([GREENHOUSE, ORCHARD], { settings: { ...ALL_SEEDS, onCapMidRound: KEEP_PASSED }, wrapTrial });
  const { result } = out;
  assert.equal(result.stop, "refused");
  assert.equal(result.incumbent, "");
  assert.equal(result.promotions, 0);
  checkNoCapRound(out, "refused");
});

test("an onCapMidRound value other than the two stops the generation with an error before any trial", async () => {
  const { result, handle } = await run([GREENHOUSE], { settings: { ...ALL_SEEDS, onCapMidRound: "keep-best" } });
  assert.equal(result.stop, "error");
  assert.match(result.error.message, /onCapMidRound/);
  assert.equal(handle.summary().trials, 0);
  assert.equal(result.incumbent, "");
});

test("a refusal stops the generation at once and the incumbent stands", async () => {
  const wrapTrial = (inner) => { let n = 0; return async (...args) => (++n === 5 ? { ok: false, error: "refused" } : inner(...args)); };
  const { result, handle } = await run([GREENHOUSE], { settings: ALL_SEEDS, wrapTrial });
  assert.equal(result.stop, "refused");
  assert.equal(result.incumbent, "");
  assert.equal(handle.summary().trials, 4);
});

test("a thrown port error stops the generation with the incumbent and the error", async () => {
  const wrapChat = () => async () => { throw new Error("boom"); };
  const { result } = await run([GREENHOUSE], { settings: ALL_SEEDS, wrapChat });
  assert.equal(result.stop, "error");
  assert.equal(result.error.message, "boom");
  assert.equal(result.incumbent, "");
});

test("transcripts and replies that name unlisted tasks never reach a chat or a block", async () => {
  const { result, handle } = await run([ORCHARD], { settings: ALL_SEEDS });
  assert.equal(result.promotions, 1);
  assert.match(result.incumbent, /Steady the ladder/);
  assert.ok(handle.sent.chats.length >= 1);
  for (const { messages } of handle.sent.chats) {
    for (const m of messages) assert.doesNotMatch(m.content, /task_id|unlisted/);
  }
  for (const t of handle.sent.trials) assert.doesNotMatch(t.block, /task_id|unlisted/);
  assert.doesNotMatch(result.incumbent, /task_id|unlisted/);
});

test("a proposer reply over the cap is cut at a line end by code points, and what ships is what was tried", async () => {
  const { result, handle } = await run([HIVE], { settings: ALL_SEEDS });
  assert.equal(result.promotions, 1);
  assert.ok(codePointLength(result.incumbent) <= 6000);
  assert.ok(result.incumbent.length > 6000, "UTF-16 length is over 6000: a length-based cut would differ");
  assert.match(result.incumbent, /frame one/);
  assert.match(result.incumbent, /frame two/);
  assert.doesNotMatch(result.incumbent, /frame three/);
  assert.ok(isNormalizedBlock(result.incumbent));
  assert.ok(handle.sent.trials.some((t) => t.block === result.incumbent));
});

test("identifier-like tokens in a block are counted, never filtered", async () => {
  const { result } = await run([LIGHTHOUSE], { settings: ALL_SEEDS });
  assert.equal(result.promotions, 1);
  assert.match(result.incumbent, /#W\d{7}/);
  assert.ok(countIdentifierLike(result.incumbent) >= 1);
});

test("the component selftest passes", () => {
  assert.equal(runG1GenerationLoopSelftest(), true);
});
